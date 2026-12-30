import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import { getOrThrow } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import { HOST_ARTIFACT_DIRECTORY, sandboxDirectory, type WorkspaceKey } from '../workspacePlan';
import type { WorkspaceSeedFileName } from '../workspacePlan/type';
import type { SandboxShelf, SandboxStorageDeps, SandboxWorkspaceRecord } from './type';

/** Host-side only: a sibling of `sandboxes/`, so no sandbox ever sees another sandbox's token. */
export const TOKENS_DIRECTORY = 'sandbox-tokens';
/** Host-side sandbox copies of the seed files, one folder per workspace, outside `P`. */
export const SANDBOX_CONFIG_DIRECTORY = 'sandbox-config';
/** The `.po-v4.lock` lease records a pid, meaningless across the sandbox boundary (spike S9). */
export const STALE_LOCK_SUFFIXES = ['.po-v4.lock', '.po-v4.lock.recovery'];
export const SEED_FILES: readonly WorkspaceSeedFileName[] = ['presets.yaml', 'domains.yaml', 'config.yaml'];
export const PRIVATE_DIRECTORY = 0o700;
export const PRIVATE_FILE = 0o600;

/** Records naming `providerId` as their sandbox; anything malformed is skipped, as the host registry skips it. */
export function workspacesForProvider(path: Path.Path, raw: string, providerId: string): SandboxWorkspaceRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((value: unknown) => {
    if (typeof value !== 'object' || value === null) return [];
    const record = value as Record<string, unknown>;
    if (record.sandbox !== providerId) return [];
    if (typeof record.id !== 'string' || record.id === '') return [];
    if (typeof record.root !== 'string' || !path.isAbsolute(record.root)) return [];
    return [{ id: record.id, root: record.root }];
  });
}

/** The host-side token file of a workspace, outside every sandbox's mounts. */
export function tokenFile(path: Path.Path, poHome: string, key: WorkspaceKey): string {
  return path.join(poHome, TOKENS_DIRECTORY, key);
}

/** Writes a fresh token to `file`, in an owner-only folder, owner-only itself. */
export async function writeToken(deps: SandboxStorageDeps, file: string, token: string): Promise<string> {
  const directory = deps.path.dirname(file);
  getOrThrow(await deps.fs.createDir(directory, { recursive: true }, deps.context));
  await deps.setMode(directory, PRIVATE_DIRECTORY);
  getOrThrow(await deps.fs.writeFile(file, token, deps.context));
  await deps.setMode(file, PRIVATE_FILE);
  return token;
}

/** Deletes lock leases under `directory`. Symbolic links are neither followed nor removed. */
export async function clearStaleLocks(deps: SandboxStorageDeps, directory: string): Promise<void> {
  const entries = getOrThrow(await deps.fs.listDir(directory, deps.context));
  for (const entry of entries) {
    const entryPath = deps.path.join(directory, entry.name);
    if (entry.kind === 'directory') await clearStaleLocks(deps, entryPath);
    else if (entry.kind === 'file' && STALE_LOCK_SUFFIXES.some((suffix) => entry.name.endsWith(suffix)))
      getOrThrow(await deps.fs.remove(entryPath, { force: true }, deps.context));
  }
}

/** Creates `P` and the given subdirectories, and returns the real path of `P`. */
export async function prepareSandboxHome(
  deps: SandboxStorageDeps,
  poHome: string,
  key: WorkspaceKey,
  subdirectories: readonly string[],
): Promise<string> {
  const created = sandboxDirectory(deps.path, poHome, key);
  getOrThrow(await deps.fs.createDir(created, { recursive: true }, deps.context));
  const sandbox = getOrThrow(await deps.fs.canonicalPath(created, deps.context));
  for (const subdirectory of subdirectories)
    getOrThrow(await deps.fs.createDir(deps.path.join(sandbox, subdirectory), { recursive: true }, deps.context));
  return sandbox;
}

/** Creates the host Artifacts shelf (never through a symlink or onto a file) and returns it and the agent dir. */
export async function prepareShelf(
  deps: SandboxStorageDeps,
  environment: Readonly<Record<string, string | undefined>>,
): Promise<SandboxShelf> {
  if (!environment.HOME) throw new Error('Workspace sandboxes need an explicit outer host HOME.');
  const agent = piAgentDirectory(environment, environment.HOME, deps.path);
  const shelf = deps.path.join(agent, HOST_ARTIFACT_DIRECTORY);
  const existing = await deps.fs.fileInfo(shelf, deps.context);
  if (existing.ok && existing.value.kind !== 'directory')
    throw new Error('The host Artifacts shelf must be a directory, not a symlink or file.');
  getOrThrow(await deps.fs.createDir(shelf, { recursive: true }, deps.context));
  const real = getOrThrow(await deps.fs.canonicalPath(shelf, deps.context));
  const agentDirectory = getOrThrow(await deps.fs.canonicalPath(agent, deps.context));
  if (!existing.ok) await deps.setMode(real, PRIVATE_DIRECTORY);
  return { shelf: real, agentDirectory };
}

/**
 * Copies the host seed files that exist into `P`, replacing what is there, and returns the copied names. The sandbox
 * reads them but may not write them: the profile denies or binds them read-only.
 */
export async function copySeedFilesToSandbox(
  deps: SandboxStorageDeps,
  poHome: string,
  sandbox: string,
): Promise<WorkspaceSeedFileName[]> {
  const copied: WorkspaceSeedFileName[] = [];
  for (const name of SEED_FILES) {
    const hostPath = deps.path.join(poHome, name);
    const info = await deps.fs.fileInfo(hostPath, deps.context);
    if (!info.ok || info.value.kind !== 'file') continue;
    const text = getOrThrow(await deps.fs.readTextFile(hostPath, deps.context));
    getOrThrow(await deps.fs.writeFile(deps.path.join(sandbox, name), text, deps.context));
    copied.push(name);
  }
  return copied;
}
