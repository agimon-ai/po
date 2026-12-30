import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { Equal } from 'effect';

import {
  WORKTREE_RECORD_VERSION,
  type WorktreeRecord,
  type WorktreeWorkflowAttempt,
} from '../../types/worktreeRegistry';
import { writeJsonAtomic } from '../atomicJson';
import { createGitFs, requireGitHost, type GitHostCapabilities, type GitHostPath } from '../gitHostCapabilities';
import { repositoryId } from '../repositoryIdentity';
import { importSparoRegistry } from '../sparoRegistryImport';
import type { SparoImportOptions, SparoImportResult } from '../sparoRegistryImport/type';
import { readWorktreeRegistryFile } from '../worktreeRegistry';

/**
 * Where this package keeps its own state.
 *
 * Outside the repository on purpose. A worktree directory inside the checkout
 * would be found by every glob the repository's own tooling runs, and would
 * resolve workspace imports against the parent checkout rather than the
 * worktree, so a session there would build the wrong source while appearing to
 * work.
 */
export function poGitRoot(
  homeDir: string | undefined,
  environment: Readonly<Record<string, string | undefined>> = {},
  path?: GitHostPath,
): string {
  if (!path) throw new Error('Git requires an admitted host path service.');
  if (!homeDir || !path.isAbsolute(homeDir)) throw new Error('Git requires an admitted absolute home directory.');
  return path.join(poHomeDirectory(homeDir, environment, path), 'git');
}

/**
 * Deliberate operator cutover, never called by normal registry discovery.
 * Stop po-sparo first and pass admitted home/environment and Git capabilities.
 * Label migration completes first; the import then owns the canonical transaction,
 * even when the canonical registry already existed. No checkout is moved.
 */
export async function importSparoWorktrees(options: SparoImportOptions): Promise<SparoImportResult> {
  const host = requireGitHost(options.host as GitHostCapabilities | undefined);
  const { path } = host;
  if (!path.isAbsolute(options.homeDirectory) || !path.isAbsolute(options.repositoryRoot))
    throw new Error('Sparo cutover requires explicit absolute home and repository roots.');
  if (!options.fs) throw new Error('Sparo cutover requires the admitted host filesystem.');
  if (!options.environment || options.sourceProviderStopped !== true)
    throw new Error('Sparo cutover requires an admitted environment and a stopped source provider.');
  const destination = await registryFile(options.repositoryRoot, options.homeDirectory, options.environment, host);
  const source = path.join(
    poHomeDirectory(options.homeDirectory, options.environment, path),
    'sparo',
    'registry',
    await repositoryId(options.repositoryRoot, host),
    'worktrees.json',
  );
  return importSparoRegistry(
    options,
    source,
    destination,
    path.join(poHomeDirectory(options.homeDirectory, options.environment, path), 'sparo', 'worktrees'),
  );
}

/** The directory every worktree for every repository is created under. */
export function worktreesRoot(
  homeDir: string | undefined,
  environment: Readonly<Record<string, string | undefined>> = {},
  path?: GitHostPath,
): string {
  if (!path) throw new Error('Git requires an admitted host path service.');
  return path.join(poGitRoot(homeDir, environment, path), 'worktrees');
}

/**
 * Remote auth for every workspace, one entry per workspace root.
 *
 * Outside every repository, so a token can never be committed, and readable
 * only by the owner. It holds secrets, which no other file here does.
 */
export function credentialsFile(
  homeDir: string | undefined,
  environment: Readonly<Record<string, string | undefined>> = {},
  path?: GitHostPath,
): string {
  if (!path) throw new Error('Git requires an admitted host path service.');
  return path.join(poGitRoot(homeDir, environment, path), 'credentials.json');
}
/** One registry file per repository, keyed by the shared git directory. */
export async function registryFile(
  repositoryRoot: string,
  homeDir: string | undefined,
  environment: Readonly<Record<string, string | undefined>> = {},
  host?: Pick<GitHostCapabilities, 'fs' | 'path' | 'hostProcess'>,
): Promise<string> {
  const resolvedHost = requireGitHost(host as GitHostCapabilities | undefined);
  const { path } = resolvedHost;
  const fs = createGitFs(resolvedHost.fs, resolvedHost.hostProcess);
  const id = await repositoryId(repositoryRoot, resolvedHost);
  const root = path.join(poGitRoot(homeDir, environment, path), 'registry');
  const canonical = path.join(root, id, 'worktrees.json');
  if (
    await fs.access(canonical).then(
      () => true,
      () => false,
    )
  )
    return canonical;
  let names: string[];
  try {
    names = await fs.readdir(root);
  } catch {
    return canonical;
  }
  const legacyFiles: string[] = [];
  for (const entry of names.filter((name) => name.endsWith(`--${id}`)).sort()) {
    const file = path.join(root, entry, 'worktrees.json');
    if (
      await fs.access(file).then(
        () => true,
        () => false,
      )
    )
      legacyFiles.push(file);
  }
  if (legacyFiles.length === 0) return canonical;
  const entries = new Map<string, WorktreeRecord>();
  const workflowAttempts = new Map<string, WorktreeWorkflowAttempt>();
  for (const file of legacyFiles) {
    const snapshot = await readWorktreeRegistryFile(file, resolvedHost);
    for (const attempt of snapshot.workflowAttempts ?? []) {
      const key = JSON.stringify([attempt.launcherSessionId, attempt.attemptId]);
      const previous = workflowAttempts.get(key);
      if (previous && !Equal.equals(previous, attempt))
        throw new Error('Conflicting legacy workflow attempt metadata.');
      workflowAttempts.set(key, attempt);
    }
    for (const entry of snapshot.entries) {
      const existing = entries.get(entry.id);
      if (existing !== undefined && !Equal.equals(existing, entry)) {
        throw new Error(`Conflicting legacy worktree registry entries for '${entry.id}'.`);
      }
      entries.set(entry.id, entry);
    }
  }
  const temporary = `${canonical}.${crypto.randomUUID()}.migration`;
  await writeJsonAtomic(
    temporary,
    {
      version: WORKTREE_RECORD_VERSION,
      entries: [...entries.values()],
      ...(workflowAttempts.size ? { workflowAttempts: [...workflowAttempts.values()] } : {}),
    },
    resolvedHost,
  );
  try {
    // Publish only if absent. A concurrent writer may already have added records.
    await fs.link(temporary, canonical);
  } catch (error) {
    if ((error as { code?: string }).code !== 'EEXIST') throw error;
  } finally {
    await fs.rm(temporary);
  }
  return canonical;
}
