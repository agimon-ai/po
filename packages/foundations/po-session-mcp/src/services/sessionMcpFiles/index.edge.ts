import type { Path } from 'effect';

import type { SessionMcpDirectories, SessionMcpFiles } from './type';

const NO_LOCAL_DISK = 'This host has no local disk: pass the session MCP files and directories it provides.';

/** The edge has no local disk. Callers pass `fileSystemSessionMcpFiles` over the host's own files instead. */
export function nodeSessionMcpFiles(_path: Path.Path): SessionMcpFiles {
  throw new Error(NO_LOCAL_DISK);
}

export function nodeSessionMcpDirectories(): SessionMcpDirectories {
  throw new Error(NO_LOCAL_DISK);
}
