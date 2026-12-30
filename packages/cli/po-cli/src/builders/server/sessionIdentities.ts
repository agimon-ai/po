import type { OpenSessionRecord } from '@agimon-ai/po-core/history';
import { COORDINATOR_SESSION_PROVENANCE, type PoPosition, type PoSessionIdentity } from '@agimon-ai/po-core/hubChannel';

/**
 * Who each assistant is: a coordinator's persona name and the position a session fills now. A holder that lost trust,
 * or was replaced, has no open tenure and so no longer shows the position.
 */
export function sessionIdentities(
  records: readonly Pick<OpenSessionRecord, 'sessionId' | 'sessionProvenance' | 'coordinator'>[],
  positions: readonly PoPosition[],
): ReadonlyMap<string, PoSessionIdentity> {
  const identities = new Map<string, PoSessionIdentity>();
  for (const { sessionId, sessionProvenance, coordinator } of records) {
    const personaName = coordinator?.name.trim();
    if (sessionProvenance === COORDINATOR_SESSION_PROVENANCE && personaName) identities.set(sessionId, { personaName });
  }
  for (const { id, title, holderSessionId, tenureOpen } of positions)
    if (holderSessionId !== undefined && tenureOpen)
      identities.set(holderSessionId, { ...identities.get(holderSessionId), position: { id, title } });
  return identities;
}
