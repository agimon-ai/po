import { defineApiContract } from '@agimon-ai/po-core/apiContracts';

/** Registry contributes a database model, not HTTP routes or socket frames. */
export const apiContracts = defineApiContract({ version: 1, http: [], sockets: [], dynamic: [] });
export default apiContracts;
