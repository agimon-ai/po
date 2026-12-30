import { operationalProjection } from '@agimon-ai/po-core/intelligence';

import { WAKE_OUTCOME_TYPE } from '../../constants/wake';
import { idleReasons } from '../../schemas/wakeCheckpoint';
import type { WakeDescription, WakeOutcomeEntry } from '../wake/type';
export function wakeSource(
  owner: { workspaceId: string; sessionId: string },
  describe: () => Promise<WakeDescription>,
  history: () => AsyncIterable<Record<string, unknown>> | undefined,
) {
  return operationalProjection('po-wake', async (out) => {
    if (owner.sessionId !== out.sessionId || owner.workspaceId !== out.workspaceId)
      throw new Error('Wake partition denied');
    const { trustedAssistant, deadlines, last } = await describe();
    if (!trustedAssistant) {
      out.partial();
      return;
    }
    const key = (kind: string, at: number) => ({
      authorityPartition: out.authorityPartition,
      kind: 'wake' as const,
      ownerType: 'session',
      ownerId: out.sessionId,
      id: JSON.stringify([kind, at]),
    });
    for (const { slot, at } of deadlines) {
      const deadline = key(slot, at);
      out.node(deadline);
      out.edge(out.session, deadline, 'scheduled');
      if (slot === 'recovery' && at <= Date.now()) out.edge(out.session, deadline, 'recovery-overdue');
    }
    const seen = new Set<string>();
    const add = (entry: Partial<WakeOutcomeEntry>) => {
      const { at, kind, status, reason } = entry;
      if (
        !kind ||
        !['routine', 'reminder', 'self', 'recovery', 'check-in', 'planner'].includes(kind) ||
        typeof at !== 'number' ||
        !Number.isSafeInteger(at)
      )
        return;
      const receipt = key(kind, at);
      if (seen.has(receipt.id)) return;
      seen.add(receipt.id);
      out.node(receipt);
      if (reason && idleReasons.includes(reason)) out.edge(out.session, receipt, reason);
      out.edge(
        out.session,
        receipt,
        status &&
          [
            'delivered',
            'no-op',
            'admitted',
            'refused',
            'covered',
            'unchanged',
            'fallback-suppressed',
            'unavailable',
          ].includes(status)
          ? status
          : 'unknown',
      );
    };
    if (last) add(last);
    const entries = history();
    if (entries)
      for await (const entry of entries) {
        if (entry['customType'] === WAKE_OUTCOME_TYPE && entry['data']) add(entry['data'] as Partial<WakeOutcomeEntry>);
        if (seen.size >= 8) break;
      }
  });
}
