export const COMMAND_NAME = 'mcp';
export const COMMAND_DESCRIPTION = 'Browse this session MCP servers: authorize, enable, disable, tools and resources';
export const SERVER_COMMAND_DESCRIPTION = 'Show MCP configuration or begin an authorization request.';
/** Matched by the hub API, which answers 503. */
export const VAULT_UNAVAILABLE = "Po's vault is unavailable, so MCP sign-ins cannot be saved.";

export const MCP_APP_CLIENT_CAPABILITIES = {
  extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app', 'text/html+skybridge'] } },
};
