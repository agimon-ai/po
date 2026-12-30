// The Session MCP URL contract. @agimon-ai/po-session-mcp serves these paths; the remote gateway, the
// browser proxy and Cloud's self-hosted Worker only need to know which paths are public, host-only, or phone-reachable.

export const SESSION_MCP_AUTHORIZATION_SERVER_DISCOVERY = '/.well-known/oauth-authorization-server';
export const SESSION_MCP_AUTHORIZE_ROUTE = '/oauth/authorize';
export const SESSION_MCP_TOKEN_ROUTE = '/oauth/token';
export const SESSION_MCP_PATTERN = /^\/api(?:\/orgs\/[^/]+)?\/workspaces\/([^/]+)\/sessions\/([^/]+)\/mcp(?:-app)?$/u;
export const SESSION_MCP_URL_TOKEN_PATTERN =
  /^\/api(?:\/orgs\/[^/]+)?\/workspaces\/([^/]+)\/sessions\/([^/]+)\/mcp(?:-app)?\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/u;
export const SESSION_MCP_SERVER_PATTERN = /^\/api\/workspaces\/([^/]+)\/mcp-servers\/([^/]+)\/mcp(?:-app)?$/u;
export const SESSION_MCP_SERVER_URL_TOKEN_PATTERN =
  /^\/api\/workspaces\/([^/]+)\/mcp-servers\/([^/]+)\/mcp(?:-app)?\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/u;
export const SESSION_MCP_SERVERS_PATTERN =
  /^\/api\/workspaces\/([^/]+)\/mcp-servers(?:\/([^/]+)(?:\/(move-preview|move))?)?$/u;
export const SESSION_MCP_ACTIVITY_PATTERN = /^\/api\/workspaces\/([^/]+)\/sessions\/([^/]+)\/mcp\/activity$/u;
export const SESSION_MCP_CONFIG_PATTERN = /^\/api\/workspaces\/([^/]+)\/sessions\/([^/]+)\/mcp\/config$/u;
export const SESSION_MCP_CLIENTS_PATTERN =
  /^\/api\/workspaces\/([^/]+)\/sessions\/([^/]+)\/mcp\/clients(?:\/([^/]+))?$/u;
export const SESSION_MCP_CONVERSATIONS_PATTERN =
  /^\/api\/workspaces\/([^/]+)\/sessions\/([^/]+)\/mcp\/conversations(?:\/([^/]+))?$/u;
/** A session's own OAuth endpoints: group 4 is the endpoint, groups 2 and 3 the workspace and session they serve. */
export const SESSION_MCP_OAUTH_PATTERN =
  /^(\/api(?:\/orgs\/[^/]+)?\/workspaces\/([^/]+)\/sessions\/([^/]+)\/mcp)\/oauth\/(authorize|token)$/u;
export const SESSION_MCP_SERVER_OAUTH_PATTERN =
  /^(\/api\/workspaces\/([^/]+)\/mcp-servers\/([^/]+)\/mcp)\/oauth\/(authorize|token)$/u;
/** RFC 8414 puts the issuer's path after the well-known segment; groups 2 and 3 are the workspace and session. */
export const SESSION_MCP_AUTHORIZATION_SERVER_PATTERN =
  /^\/\.well-known\/oauth-authorization-server(\/api(?:\/orgs\/[^/]+)?\/workspaces\/([^/]+)\/sessions\/([^/]+)\/mcp)$/u;
export const SESSION_MCP_SERVER_AUTHORIZATION_SERVER_PATTERN =
  /^\/\.well-known\/oauth-authorization-server(\/api\/workspaces\/([^/]+)\/mcp-servers\/([^/]+)\/mcp)$/u;
export const SESSION_MCP_PROTECTED_RESOURCE_PATTERN =
  /^\/\.well-known\/oauth-protected-resource(\/api(?:\/orgs\/[^/]+)?\/workspaces\/[^/]+\/sessions\/[^/]+\/mcp(?:-app)?)$/u;
export const SESSION_MCP_SERVER_PROTECTED_RESOURCE_PATTERN =
  /^\/\.well-known\/oauth-protected-resource(\/api\/workspaces\/[^/]+\/mcp-servers\/[^/]+\/mcp(?:-app)?)$/u;

export function sessionMcpPath(workspaceId: string, sessionId: string, organizationId?: string): string {
  const prefix = organizationId === undefined ? '/api' : `/api/orgs/${encodeURIComponent(organizationId)}`;
  return `${prefix}/workspaces/${encodeURIComponent(workspaceId)}/sessions/${encodeURIComponent(sessionId)}/mcp`;
}

export function isPublicSessionMcpRoute(method: string, pathname: string): boolean {
  return (
    SESSION_MCP_PATTERN.test(pathname) ||
    SESSION_MCP_URL_TOKEN_PATTERN.test(pathname) ||
    SESSION_MCP_SERVER_PATTERN.test(pathname) ||
    SESSION_MCP_SERVER_URL_TOKEN_PATTERN.test(pathname) ||
    (method === 'GET' &&
      (SESSION_MCP_PROTECTED_RESOURCE_PATTERN.test(pathname) ||
        SESSION_MCP_SERVER_PROTECTED_RESOURCE_PATTERN.test(pathname))) ||
    (method === 'GET' &&
      (pathname === SESSION_MCP_AUTHORIZATION_SERVER_DISCOVERY || pathname === SESSION_MCP_AUTHORIZE_ROUTE)) ||
    (method === 'POST' && pathname === SESSION_MCP_TOKEN_ROUTE)
  );
}

/**
 * The unauthenticated OAuth paths of `oauthRouting: 'session'`: a session's own authorize and token endpoints and
 * the discovery document for its issuer. Each names its workspace and session, so a gateway can find the owner of
 * the session before it forwards. Kept apart from `isPublicSessionMcpRoute`, which Node's auth surface relies on.
 */
export function isSessionScopedOAuthRoute(method: string, pathname: string): boolean {
  const endpoint = (SESSION_MCP_OAUTH_PATTERN.exec(pathname) ?? SESSION_MCP_SERVER_OAUTH_PATTERN.exec(pathname))?.[4];
  return (
    (method === 'GET' && endpoint === 'authorize') ||
    (method === 'POST' && endpoint === 'token') ||
    (method === 'GET' &&
      (SESSION_MCP_AUTHORIZATION_SERVER_PATTERN.test(pathname) ||
        SESSION_MCP_SERVER_AUTHORIZATION_SERVER_PATTERN.test(pathname)))
  );
}

export function isSessionMcpHostRoute(pathname: string): boolean {
  return (
    SESSION_MCP_ACTIVITY_PATTERN.test(pathname) ||
    SESSION_MCP_CONFIG_PATTERN.test(pathname) ||
    SESSION_MCP_CLIENTS_PATTERN.test(pathname) ||
    SESSION_MCP_CONVERSATIONS_PATTERN.test(pathname) ||
    SESSION_MCP_SERVERS_PATTERN.test(pathname)
  );
}

/**
 * The Session MCP management a sealed remote device may reach, which is what Settings uses:
 * the config, listing and creating a session's clients, and revoking one. Creating and
 * revoking are step-up gated. Activity and conversations stay on the host.
 */
export function isSessionMcpPhoneRoute(method: string, pathname: string): boolean {
  if (method === 'GET' && SESSION_MCP_CONFIG_PATTERN.test(pathname)) return true;
  const clients = SESSION_MCP_CLIENTS_PATTERN.exec(pathname);
  if (clients === null) return false;
  return clients[3] === undefined ? method === 'GET' || method === 'POST' : method === 'DELETE';
}
