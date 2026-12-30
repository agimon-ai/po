import type { Path } from 'effect';

import type { DelegationPlatform } from '../delegation';
import type { ProcessLivenessHost } from '../processLiveness';

export interface DelegationProcessHost extends ProcessLivenessHost {
  readonly pid: number;
}

function formatBriefPath(path: Path.Path, entry: string, cwd: string): string {
  if (!path.isAbsolute(entry)) return path.normalize(entry);
  const relative = path.relative(cwd, entry);
  // Outside the run directory the original beats a `../../` chain.
  return relative && !relative.startsWith('..') ? relative : entry;
}

/** Supply edge-owned identity and path facilities to the host-neutral manager. */
export function createNodeDelegationPlatform(
  path: Path.Path,
  environment: Readonly<Record<string, string | undefined>> = {},
  _hostProcess?: DelegationProcessHost,
): DelegationPlatform {
  return {
    environment,
    processId: 0,
    createRequestId: () => crypto.randomUUID(),
    formatBriefPath: (entry, cwd) => formatBriefPath(path, entry, cwd),
  };
}
