import { defineApiContract } from '@agimon-ai/po-core/apiContracts';

/** The server plugin contributes the Help guide only; the Session MCP routes are served by the host it is composed into. */
export const apiContracts = defineApiContract({ version: 1, http: [], sockets: [], dynamic: [] });
export default apiContracts;
