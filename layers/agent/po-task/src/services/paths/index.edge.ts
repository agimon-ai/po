import type { FileSystem } from '@agimon-ai/po-core/platform';
import { SUBAGENT_CHILD_ENV, SUBAGENT_PARENT_SESSION_ENV } from '@agimon-ai/po-session/childProcess';
import type { Path } from 'effect';

export const STORE_PATH_ENV = 'PO_TASK_STORE';

/** Resolve the tree root without relying on extension startup order. */
export function resolveSessionKey(
  rootSessionId: string,
  env: Readonly<Record<string, string | undefined>> = {},
): string {
  if (!env[SUBAGENT_CHILD_ENV]) return rootSessionId;
  const parentSessionId = env[SUBAGENT_PARENT_SESSION_ENV]?.trim();
  if (!parentSessionId) throw new Error(`${SUBAGENT_PARENT_SESSION_ENV} is required in a subagent child`);
  return parentSessionId;
}

/** Resolve one root session tree to a task document under the Pi agent directory. */
export function resolveStorePath(
  path: Path.Path,
  cwd: string = '/',
  env: Readonly<Record<string, string | undefined>> = {},
  sessionKey: string = 'standalone',
): string {
  const override = env[STORE_PATH_ENV]?.trim();
  if (override) return path.resolve(cwd, override);

  const trimmedSessionKey = sessionKey.trim();
  if (!trimmedSessionKey) throw new Error('po-task session id cannot be blank');
  return path.join(env.HOME ?? '/home/po', '.po', 'po-task', encodeURIComponent(trimmedSessionKey), 'tasks.json');
}

/** Whether a deliberate unscoped task-store override is active. */
export function hasStorePathOverride(env: Readonly<Record<string, string | undefined>> = {}): boolean {
  return Boolean(env[STORE_PATH_ENV]?.trim());
}

export interface StoreSweepResult {
  removed: string[];
  errors: string[];
}
// Hosted stores belong to session objects and are removed with them, never swept across sessions.
export async function sweepStoreFiles(
  _path: Path.Path,
  _current: string,
  _ttlMs: number,
  _now = Date.now(),
  _fileSystem?: FileSystem,
  _hostProcess?: { readonly pid: number },
): Promise<StoreSweepResult> {
  return { removed: [], errors: [] };
}
export function createStoreSweeper(
  _path: Path.Path,
  _fileSystem?: FileSystem,
  _hostProcess?: { readonly pid: number },
) {
  return (_current: string, _ttlMs: number, _now = Date.now()): Promise<StoreSweepResult> | undefined => undefined;
}
export function lockPathFor(storePath: string): string {
  return `${storePath}.lock`;
}
export function tempPathFor(storePath: string, _pid = 0, suffix: string = crypto.randomUUID()): string {
  return `${storePath}.tmp.${suffix}`;
}
