import type { PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';

export function visibility(
  resolve: () => IntelligenceAuthorityContext | undefined,
  chart: () => PoPositionsService | undefined,
) {
  const auth = resolve();
  if (!auth?.trustedAssistant || !auth.workspaceId || !auth.sessionId) return;
  const partition = JSON.stringify([auth.workspaceId, auth.sessionId]);
  function stamp(active: IntelligenceAuthorityContext | undefined) {
    const positions = chart();
    const seat = positions?.verifyCaller({ sessionId: auth?.sessionId ?? '', main: true });
    return JSON.stringify([
      active?.trustedAssistant,
      active?.authorityFingerprint,
      active?.sessionGeneration,
      active?.partitionKey,
      active?.workspaceId,
      active?.sessionId,
      seat?.ok ? [seat.position.id, seat.position.tenure, seat.position.revision] : null,
    ]);
  }
  const initial = stamp(auth);
  return { partition, current: () => initial === stamp(resolve()) };
}
