// Host seam for remote URL MCP servers on hosts without a filesystem config. Edge-safe: no MCP proxy import.
// `readSavedMcpState` is the owner side: the host that keeps the saved files reads them in the shape a session takes.
export {
  connectRemoteMcpServers,
  PO_MCP_REMOTE_SERVERS_CONTRACT,
  PO_MCP_REMOTE_SERVERS_SERVICE,
  REMOTE_MCP_MAX_BYTES,
  REMOTE_MCP_MAX_TOOLS,
  REMOTE_MCP_TIMEOUT_MS,
  type RemoteMcpConnection,
} from '../services/remoteMcp';
export type { PoMcpRemoteServer, PoMcpRemoteServersService, RemoteMcpFailure } from '../services/remoteMcp/type';
export { readSavedMcpState } from '../services/savedMcpState';
export type { SavedMcpSkip, SavedMcpState, SavedMcpStateLocation } from '../services/savedMcpState/type';
