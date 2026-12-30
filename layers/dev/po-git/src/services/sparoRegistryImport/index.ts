import { BACKGROUND_CONTEXT, getOrThrow, withAbortSignal } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { Cause, Effect } from 'effect';
import { Equal } from 'effect';

import type { WorktreeRecord, WorktreeRegistryFile } from '../../types/worktreeRegistry';
import { writeJsonAtomic } from '../atomicJson';
import { runGitProgram } from '../gitEffect';
import { requireGitHost, type GitHostCapabilities } from '../gitHostCapabilities';
import { gitCommonDirectory } from '../repositoryIdentity';
import { createWorktreeRegistry, parseWorktreeRegistry, readWorktreeRegistryFile } from '../worktreeRegistry';
import type { SparoImportOptions, SparoImportResult } from './type';

function refuse(reason: string): never {
  throw new Error(`Sparo registry import refused: ${reason}. No import was committed.`);
}

function sourceEntries(text: string): WorktreeRecord[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return refuse('malformed source JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return refuse('malformed source registry');
  const file = value as { version?: unknown; entries?: unknown };
  if (file.version !== 2 || !Array.isArray(file.entries)) return refuse('expected Sparo v2 records');
  const entries = file.entries.map((value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return refuse('malformed source record');
    const record = value as Record<string, unknown>;
    if (record.version !== 2 || record.provider !== 'po-sparo' || record.backend !== undefined)
      return refuse('unsupported source provider or backend');
    if (['sparseProfile', 'sparseFingerprint'].some((key) => Object.hasOwn(record, key)))
      return refuse('source contains destination-only sparse fields');
    for (const key of ['baseCommit', 'fingerprint', 'reservationId']) {
      if (Object.hasOwn(record, key) && (typeof record[key] !== 'string' || record[key] === ''))
        return refuse(`invalid ${key}`);
    }
    if (Object.hasOwn(record, 'setupStage') && !['none', 'started', 'failed'].includes(String(record.setupStage)))
      return refuse('invalid setup stage');
    if (Object.hasOwn(record, 'workflow')) {
      const workflow = record.workflow;
      if (!workflow || typeof workflow !== 'object' || Array.isArray(workflow)) return refuse('invalid workflow');
      const evidence = workflow as Record<string, unknown>;
      for (const key of ['attemptId', 'fingerprint']) {
        if (typeof evidence[key] !== 'string' || evidence[key] === '') return refuse(`invalid workflow ${key}`);
      }
      if (!['spawned', 'admitted', 'retained'].includes(String(evidence.state)))
        return refuse('invalid workflow state');
      for (const key of ['admissionId', 'runId', 'reason']) {
        if (Object.hasOwn(evidence, key) && typeof evidence[key] !== 'string') return refuse(`invalid workflow ${key}`);
      }
    }
    const { profile, fingerprint, ...preserved } = record;
    return {
      ...preserved,
      provider: 'po-git',
      ...(Object.hasOwn(record, 'profile') ? { sparseProfile: profile } : {}),
      ...(Object.hasOwn(record, 'fingerprint') ? { sparseFingerprint: fingerprint } : {}),
    };
  });
  return parseWorktreeRegistry({ version: 2, entries });
}

/**
 * The caller has stopped po-sparo. Destination lock is outermost; the source's
 * actual directory-lock protocol excludes a racing old writer through publish.
 * Only that transient source sidecar is touched, never its records or checkouts.
 */
export async function importSparoRegistry(
  options: SparoImportOptions,
  source: string,
  destination: string,
  managedRoot: string,
): Promise<SparoImportResult> {
  const host = requireGitHost(options.host as GitHostCapabilities | undefined);
  const { path } = host;
  const files = options.fs;
  const context = options.signal ? withAbortSignal(options.signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
  const canonical = async (file: string) => getOrThrow(await files.canonicalPath(file, context));
  const readText = async (file: string) => getOrThrow(await files.readTextFile(file, context));
  const inside = (root: string, candidate: string) => {
    const relative = path.relative(root, candidate);
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  if (options.sourceProviderStopped !== true) return refuse('stop the source provider before cutover');
  const result = { source, destination, imported: 0, duplicates: 0 };
  return createWorktreeRegistry(destination, { host }).transaction(async () => {
    const current = await readWorktreeRegistryFile(destination, host);
    if (current.sparoImport) {
      if (current.sparoImport.source !== source) return refuse('completion belongs to a different source');
      return { ...result, status: 'already-imported' };
    }
    const sourceInfo = await files.fileInfo(source, context);
    if (!sourceInfo.ok && sourceInfo.error.code === 'not_found') return { ...result, status: 'source-absent' };
    getOrThrow(sourceInfo);
    return createWorktreeRegistry(source, { createDirectory: false, host }).transaction(async () => {
      const snapshot = await readText(source);
      const imported = sourceEntries(snapshot);
      const common = await gitCommonDirectory(options.repositoryRoot, host);
      if (!common) return refuse('destination is not a Git repository');
      const identity = await canonical(common);
      const canonicalManagedRoot = imported.length ? await canonical(managedRoot) : managedRoot;
      // A prunable worktree (folder deleted outside Git) can never match an existing checkout, so skip it.
      const listed = await runGitProgram(
        Effect.forEach(
          await options.git.listWorktreePaths(options.repositoryRoot),
          Effect.fnUntraced(function* (entry: string) {
            const resolved = yield* Effect.tryPromise({
              try: () => files.canonicalPath(entry, context),
              catch: (cause) => new Cause.UnknownError(cause),
            });
            return !resolved.ok && resolved.error.code === 'not_found' ? undefined : getOrThrow(resolved);
          }),
          { concurrency: 8 },
        ),
        undefined,
        options.signal,
      );
      const membership = new Set(listed.filter((entry) => entry !== undefined));
      const combined = [...current.entries];
      for (const entry of imported) {
        options.signal?.throwIfAborted();
        if (!path.isAbsolute(entry.path) || !path.isAbsolute(entry.repositoryRoot)) return refuse('non-absolute path');
        const entryCommon = await gitCommonDirectory(entry.repositoryRoot, host);
        const checkoutCommon = await gitCommonDirectory(entry.path, host);
        if (
          !entryCommon ||
          !checkoutCommon ||
          (await canonical(entryCommon)) !== identity ||
          (await canonical(checkoutCommon)) !== identity
        )
          return refuse(`wrong repository for '${entry.id}'`);
        const realPath = await canonical(entry.path);
        if (!inside(managedRoot, path.resolve(entry.path)) || !inside(canonicalManagedRoot, realPath))
          return refuse(`'${entry.id}' is outside the admitted Sparo worktrees root`);
        if (getOrThrow(await files.fileInfo(path.join(realPath, '.git'), context)).kind !== 'file')
          return refuse(`'${entry.id}' is not a linked worktree`);
        if (!membership.has(realPath)) return refuse(`Git does not list '${entry.id}'`);
        if ((await options.git.currentBranch(entry.path)) !== entry.branch)
          return refuse(`branch mismatch for '${entry.id}'`);
        if (!entry.sessionId || !Number.isFinite(Date.parse(entry.createdAt)))
          return refuse(`invalid ownership or timestamp for '${entry.id}'`);
        const collisions: WorktreeRecord[] = [];
        for (const existing of combined) {
          // realpath when present, lexical identity for stale canonical records.
          const resolved = await files.canonicalPath(existing.path, context);
          const existingPath =
            !resolved.ok && resolved.error.code === 'not_found' ? path.resolve(existing.path) : getOrThrow(resolved);
          if (
            existing.id === entry.id ||
            existingPath === realPath ||
            existing.sessionId === entry.sessionId ||
            ('reservationId' in entry && 'reservationId' in existing && entry.reservationId === existing.reservationId)
          )
            collisions.push(existing);
        }
        if (collisions.length) {
          if (collisions.length !== 1 || !Equal.equals(collisions[0], entry))
            return refuse(`conflicting id, path or owner for '${entry.id}'`);
          result.duplicates++;
        } else {
          combined.push(entry);
          result.imported++;
        }
      }
      // Detect out-of-protocol writes as well. A stopped provider remains a
      // prerequisite, not a claim of safety while both plugins are running.
      if ((await readText(source)) !== snapshot) return refuse('source changed during import');
      options.signal?.throwIfAborted();
      const value: WorktreeRegistryFile = {
        version: 2,
        entries: combined,
        ...(current.workflowAttempts ? { workflowAttempts: current.workflowAttempts } : {}),
        sparoImport: {
          source,
          sourceDigest: sha256(snapshot),
          completedAt: new Date().toISOString(),
          recordIds: imported.map((entry) => entry.id),
        },
      };
      parseWorktreeRegistry(value, path);
      await writeJsonAtomic(destination, value, host);
      return { ...result, status: 'imported' };
    }, options.signal);
  }, options.signal);
}
