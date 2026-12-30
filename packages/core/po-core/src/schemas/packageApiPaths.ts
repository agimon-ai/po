/** The resource an API request path addresses. `rest` is what follows it exactly as sent: `''` and `'/'` differ. */
export type PoResource =
  | { kind: 'host'; rest: string }
  | { kind: 'network'; networkId: string; rest: string }
  | { kind: 'workspace'; workspaceId: string; rest: string }
  | { kind: 'session'; workspaceId: string; sessionId: string; rest: string };

export type PoResourcePath =
  | { status: 'ok'; resource: PoResource }
  /** An id with broken percent escapes names nothing, so no policy can be asked about it. */
  | { status: 'malformed' }
  /** Not an API path. */
  | { status: 'none' };

const RESOURCE_PATH = /^\/api(?:\/networks\/([^/]+)|\/workspaces\/([^/]+)(?:\/sessions\/([^/]+))?)?(\/.*)?$/u;

/**
 * Reads the ids of an API path, each decoded once. It names a resource and grants nothing: every caller still asks
 * its own authorization policy, and matches `rest` against the routes it owns.
 */
export function parsePoResourcePath(pathname: string): PoResourcePath {
  const match = RESOURCE_PATH.exec(pathname);
  if (!match) return { status: 'none' };
  const rest = match[4] ?? '';
  try {
    if (match[1] !== undefined)
      return { status: 'ok', resource: { kind: 'network', networkId: decodeURIComponent(match[1]), rest } };
    if (match[2] === undefined) return { status: 'ok', resource: { kind: 'host', rest } };
    const workspaceId = decodeURIComponent(match[2]);
    return {
      status: 'ok',
      resource:
        match[3] === undefined
          ? { kind: 'workspace', workspaceId, rest }
          : { kind: 'session', workspaceId, sessionId: decodeURIComponent(match[3]), rest },
    };
  } catch {
    return { status: 'malformed' };
  }
}
