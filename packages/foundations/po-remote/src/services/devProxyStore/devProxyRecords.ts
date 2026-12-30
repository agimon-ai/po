import type { PoHostProcessService } from '@agimon-ai/po-contract';
import type { Path } from 'effect';

import type { DevProxyTarget } from '../../types/remoteContract';
import { validateTargetName } from '../devProxyPolicy';

/**
 * Registered proxy targets on disk.
 *
 * Persisted, unlike a remote session, because a target is a name the developer
 * typed into their own build configuration as `base: '/devproxy/<name>/'`.
 * Losing it on restart would silently break that line, and the file holds no
 * secret: a port number and a label the operator chose while sitting at the
 * machine.
 */

export const TARGETS_FILE = 'dev-proxy.json';
export const DIRECTORY_MODE = 0o700;
export const FILE_MODE = 0o600;
/** Any bit set for group or other; a state file readable by another account is worth repairing. */
const LOOSE_MODE_MASK = 0o077;

/** Whether a file mode lets another account read the file. */
export function isLooseMode(mode: number): boolean {
  return (mode & LOOSE_MODE_MASK) !== 0;
}

export interface DevProxyStoreOptions {
  readonly path: Path.Path;
  /** The same directory the remote-access store uses; defaults to ~/.po/web. */
  stateDir: string;
  /** Host process capabilities for inspecting and tightening POSIX modes on existing files. */
  readonly hostProcess?: Pick<PoHostProcessService, 'fileMode' | 'setFileMode'>;
  onNotice?: (message: string) => void;
}

/**
 * Rebuilds one record, dropping anything the current policy would refuse.
 *
 * The file is revalidated on read rather than trusted, because a name that was
 * legal when written is not necessarily legal now, and an edited file must not
 * be able to introduce a target the API would have rejected.
 */
function parseTarget(value: unknown): DevProxyTarget | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Partial<DevProxyTarget>;
  const name = validateTargetName(record.name);
  if (!name.ok) return undefined;
  if (typeof record.port !== 'number' || !Number.isSafeInteger(record.port)) return undefined;
  const createdAt = typeof record.createdAt === 'number' ? record.createdAt : 0;
  return { name: name.name, port: record.port, createdAt };
}

export function parseDevProxyTargets(
  raw: string,
  targetsPath: string,
  notice: (message: string) => void,
): DevProxyTarget[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    notice(`dev proxy targets at ${targetsPath} are not valid JSON; none will load`);
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.map(parseTarget).filter((target): target is DevProxyTarget => target !== undefined);
}

export function serializeDevProxyTargets(targets: readonly DevProxyTarget[]): string {
  return `${JSON.stringify(targets, undefined, 2)}\n`;
}
