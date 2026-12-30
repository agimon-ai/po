import { defineApiContract } from '@agimon-ai/po-core/apiContracts';

/** This server plugin contributes lifecycle and registry services only, with no separate HTTP or socket surface. */
export const apiContracts = defineApiContract({ version: 1, http: [], sockets: [], dynamic: [] });
export default apiContracts;
