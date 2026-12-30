// Type-only, so the native bundle that reads this table never imports the web contract at runtime.
import type { ApiResponseOf, ApiRoutes } from '@agimon-ai/po-core/web';

import {
  MCP_AUTHORIZATION_API_PATH,
  MCP_DISCOVERY_API_PATH,
  MCP_FLOW_ID_PARAM,
  MCP_HOST_SERVERS_API_PATH,
  MCP_REPOSITORY_API_PATH,
  MCP_REPOSITORY_ID_QUERY,
  MCP_REPOSITORY_SECRETS_API_PATH,
  MCP_SESSION_SECRETS_API_PATH,
  MCP_SESSION_TOOL_API_PATH,
  MCP_SESSION_TOOL_NAME_QUERY,
  MCP_SERVERS_API_PATH,
  MCP_SETTINGS_API_PATH,
  MCP_SESSION_TOOL_SERVER_QUERY,
  type McpAddServerResult,
  type McpMutateServerResult,
  type McpAuthorizationFlow,
  type McpHostServers,
  type McpHostSettingsView,
  type McpRepositoryCatalog,
  type McpSessionServerList,
  type McpSessionToolDetail,
  type McpSessionSignIn,
  type McpSupplySecretResult,
} from './webMcp';

/** One authorization flow, addressed by id below the flow collection. */
const AUTHORIZATION_FLOW_PATH = `${MCP_AUTHORIZATION_API_PATH}/:${MCP_FLOW_ID_PARAM}`;

/**
 * This package's routes, as data.
 *
 * No scope and no base path. The build reads both off
 * `src/extensions/(backend)/api/mcp/`, so the mount is stated once, by the
 * folder that creates it. The sub-paths come from `webMcp`, which already owned
 * them, so this table names where a route sits and nothing else.
 *
 * This is the one file the hub handler and the settings panel both read, so a
 * path cannot move on one side alone. The handler matches on these strings
 * rather than parsing its own copies of them.
 *
 * `:flowId` is the client's parameter syntax; the handler reads the segment off
 * the same path, so the two cannot disagree about where the id sits.
 */
export const routes = {
  catalog: {
    method: 'GET',
    path: MCP_REPOSITORY_API_PATH,
    query: [MCP_REPOSITORY_ID_QUERY, 'environmentId'],
    response: undefined as unknown as ApiResponseOf<McpRepositoryCatalog>,
  },
  discover: {
    method: 'POST',
    path: MCP_DISCOVERY_API_PATH,
    response: undefined as unknown as ApiResponseOf<McpRepositoryCatalog>,
  },
  removeSignIn: {
    method: 'DELETE',
    path: '/repository/sign-in',
    response: undefined as unknown as ApiResponseOf<{
      removed: true;
      configurationPreserved: true;
      providerRevoked: false;
    }>,
  },
  authorize: {
    method: 'POST',
    path: MCP_AUTHORIZATION_API_PATH,
    response: undefined as unknown as ApiResponseOf<McpAuthorizationFlow>,
  },
  /** Stores one key a configured server asks for, bound to its destination. Owner-only; never echoed. */
  repositorySecret: {
    method: 'POST',
    path: MCP_REPOSITORY_SECRETS_API_PATH,
    response: undefined as unknown as ApiResponseOf<McpSupplySecretResult>,
  },
  readAuthorization: {
    method: 'GET',
    path: AUTHORIZATION_FLOW_PATH,
    query: [MCP_REPOSITORY_ID_QUERY],
    response: undefined as unknown as ApiResponseOf<McpAuthorizationFlow>,
  },
  /** The same path as `readAuthorization`; the method is the whole of the difference. */
  cancelAuthorization: {
    method: 'DELETE',
    path: AUTHORIZATION_FLOW_PATH,
    query: [MCP_REPOSITORY_ID_QUERY],
    response: undefined as unknown as ApiResponseOf<McpAuthorizationFlow>,
  },
  /** Adds one server to the repository's `.mcp.json` or the person's own config, by the body's scope. */
  addServer: {
    method: 'POST',
    path: MCP_SERVERS_API_PATH,
    response: undefined as unknown as ApiResponseOf<McpAddServerResult>,
  },
  editServer: {
    method: 'PATCH',
    path: MCP_SERVERS_API_PATH,
    response: undefined as unknown as ApiResponseOf<McpMutateServerResult>,
  },
  removeServer: {
    method: 'DELETE',
    path: MCP_SERVERS_API_PATH,
    response: undefined as unknown as ApiResponseOf<McpMutateServerResult>,
  },
  hostServers: {
    method: 'GET',
    path: MCP_HOST_SERVERS_API_PATH,
    response: undefined as unknown as ApiResponseOf<McpHostServers>,
  },
  readSettings: {
    method: 'GET',
    path: MCP_SETTINGS_API_PATH,
    response: undefined as unknown as ApiResponseOf<McpHostSettingsView>,
  },
  /** The same path as `readSettings`; saves the body and answers with what was saved. */
  saveSettings: {
    method: 'PUT',
    path: MCP_SETTINGS_API_PATH,
    response: undefined as unknown as ApiResponseOf<McpHostSettingsView>,
  },
  sessionServers: {
    method: 'GET',
    path: '/servers',
    response: undefined as unknown as ApiResponseOf<McpSessionServerList>,
  },
  sessionSignIn: {
    method: 'GET',
    path: '/sign-in',
    query: [MCP_SESSION_TOOL_SERVER_QUERY],
    response: undefined as unknown as ApiResponseOf<McpSessionSignIn>,
  },
  sessionSignInRemove: {
    method: 'POST',
    path: '/sign-in/remove',
    response: undefined as unknown as ApiResponseOf<{ removed: true }>,
  },
  /** Session scope: one available tool's registered name, description and schema. */
  sessionTool: {
    method: 'GET',
    path: MCP_SESSION_TOOL_API_PATH,
    query: [MCP_SESSION_TOOL_SERVER_QUERY, MCP_SESSION_TOOL_NAME_QUERY],
    response: undefined as unknown as ApiResponseOf<McpSessionToolDetail>,
  },
  /** Session scope: stores a secret the session reported missing. Owner-only; the value is never echoed. */
  sessionSecret: {
    method: 'POST',
    path: MCP_SESSION_SECRETS_API_PATH,
    response: undefined as unknown as ApiResponseOf<McpSupplySecretResult>,
  },
} as const satisfies ApiRoutes;
