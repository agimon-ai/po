import type { Path } from 'effect';

import type { SandboxPaths } from './type';

// Control characters, quotes and backslashes could break out of an SBPL string literal.
// oxlint-disable-next-line no-control-regex -- rejecting control characters is the point
const UNSAFE_PATH = /[\u0000-\u001f\u007f"\\]/u;

function inside(path: Path.Path, parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Refuses a workspace and host paths a native sandbox profile cannot safely grant. Every path must be absolute and
 * already canonical (the caller resolves real paths); the root may not be or hold the host home, Po home or agent
 * directory; the shelf may not hold the agent directory; and no path may name a socket file.
 */
export function assertSandboxPaths(path: Path.Path, root: string, paths: SandboxPaths): void {
  const named: [string, string][] = [
    ['workspace root', root],
    ['Po home', paths.poHome],
    ['agent directory', paths.agentDir],
    ['home directory', paths.homeDirectory],
    ['Artifacts shelf', paths.shelf],
    ...(paths.socketDir === undefined ? [] : ([['socket directory', paths.socketDir]] as [string, string][])),
  ];
  for (const [label, value] of named) {
    if (!path.isAbsolute(value)) throw new Error(`The ${label} must be an absolute path.`);
    if (UNSAFE_PATH.test(value)) throw new Error(`The ${label} contains characters a sandbox profile cannot hold.`);
    if (path.normalize(value) !== value || (value.length > 1 && value.endsWith(path.sep)))
      throw new Error(`The ${label} must be a canonical path.`);
    if (value.endsWith('.sock')) throw new Error(`The ${label} must not name a socket.`);
  }
  if (root === path.parse(root).root) throw new Error('The workspace root cannot be the filesystem root.');
  for (const [label, value] of [
    ['home directory', paths.homeDirectory],
    ['Po home', paths.poHome],
    ['agent directory', paths.agentDir],
  ] as const) {
    if (inside(path, root, value)) throw new Error(`The workspace root cannot be or contain the ${label}.`);
  }
  if (inside(path, paths.shelf, paths.agentDir))
    throw new Error('The Artifacts shelf cannot be or contain the agent directory.');
}
