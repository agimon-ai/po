/** Wrapper entry used by non-Po clients to expose `mcp-config.yaml` as one MCP. */
export const PROXY_SERVER_NAME = 'mcp-proxy';

/** Every name a client may give the wrapper entry. */
export const PROXY_SERVER_ALIASES: ReadonlySet<string> = new Set([PROXY_SERVER_NAME, 'agiflow-proxy']);

/** Whether a server name is the proxy wrapper, which Po strips on load instead of connecting. */
export function isProxyWrapper(name: string): boolean {
  return PROXY_SERVER_ALIASES.has(name);
}
