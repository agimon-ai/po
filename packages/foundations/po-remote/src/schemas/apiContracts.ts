import { defineApiContract } from '@agimon-ai/po-core/apiContracts';

/** The server plugin contributes the Help guide only; it serves no HTTP or socket surface of its own. */
export const apiContracts = defineApiContract({ version: 1, http: [], sockets: [], dynamic: [] });
export default apiContracts;
