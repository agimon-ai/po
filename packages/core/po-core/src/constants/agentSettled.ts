/** Journal entry the direct harness appends when an agent run settles; the hub reads it back. */
export const AGENT_SETTLED_ENTRY_TYPE = 'po.agent-settled';
/** Only listener cleanup uses this namespace, never native runs or tasks. */
export const SETTLEMENT_PREFIX = 'settling:';
