import type { Path } from 'effect';

import type { SessionMcpDirectories, SessionMcpFiles } from './type';

const NO_LOCAL_DISK = 'This host has no local disk: pass the session MCP files and directories it provides.';

/** Callers must pass `fileSystemSessionMcpFiles` over the injected host FileSystem. */
export function nodeSessionMcpFiles(_path: Path.Path): SessionMcpFiles {
  throw new Error(NO_LOCAL_DISK);
}

/** Callers must pass `fileSystemSessionMcpDirectories` over the injected host FileSystem. */
export function nodeSessionMcpDirectories(): SessionMcpDirectories {
  throw new Error(NO_LOCAL_DISK);
}
