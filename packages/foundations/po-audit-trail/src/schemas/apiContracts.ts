import { defineApiContract } from '@agimon-ai/po-core/apiContracts';

/** Audit trail contributes a code-mode namespace, resource registry, and lifecycle hooks, not HTTP routes or socket frames. */
export const apiContracts = defineApiContract({ version: 1, http: [], sockets: [], dynamic: [] });
export default apiContracts;
