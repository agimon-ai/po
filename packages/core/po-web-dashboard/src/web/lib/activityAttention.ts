import type { ActivityGroupContribution } from '@agimon-ai/po-core/web';

import type { SessionSummary } from '../../types/hub';
import { activityWaitingCount, pendingAsksCount } from './sessionRailModel';

/** One session only. Sources count distinct requests, not cards or dialog visibility. */
export function selectActivityAttention(
  sessionId: string,
  summary: SessionSummary | undefined,
  groups: readonly Pick<ActivityGroupContribution, 'name' | 'attentionCountSource'>[],
) {
  const current = summary?.id === sessionId ? summary : undefined;
  const approvals = current?.pendingApprovalCount ?? 0;
  const asksTotal = pendingAsksCount(current?.pendingAsks);
  const counts = new Map<string, number>();
  if (approvals > 0) counts.set('approval', approvals);
  if (current?.pendingAsks !== undefined) {
    for (const [source, count] of Object.entries(current.pendingAsks)) {
      if (Number.isSafeInteger(count) && count > (counts.get(source) ?? 0)) counts.set(source, count);
    }
  }
  for (const { name, attentionCountSource } of groups) {
    const count = attentionCountSource?.getSnapshot(sessionId) ?? 0;
    if (Number.isSafeInteger(count) && count > (counts.get(name) ?? 0)) counts.set(name, count);
  }
  // Keep independent background attention. awaitingInput is a dialog flag, not another request.
  let waitingCount = activityWaitingCount(current) - approvals - asksTotal;
  for (const count of counts.values()) waitingCount += count;
  return { waitingCount, actionableGroups: [...counts.keys()] };
}
