/**
 * Reconciles live channel frames with the host snapshot for sessions a host snapshot covers.
 *
 * DESIGN PATTERNS:
 * - The host snapshot is authoritative for removals: a channel frame may add or update cards but never
 *   removes a snapshot-backed card on its own. The caller schedules a snapshot pass to settle removals.
 * - A per-session epoch counts channel frames and answers. A snapshot pass applies a session only when its
 *   epoch did not change while the pass was in flight, so a stale snapshot never resurrects a decided card.
 */
import type { ApprovalCardWire } from '../../../../../types/approvalActivity';

export interface ChannelReconcileResult {
  readonly approvals: readonly ApprovalCardWire[];
  /** True when the frame left out a card the store holds; a snapshot pass must confirm the removal. */
  readonly shrank: boolean;
}

/** Merges a channel frame into snapshot-backed cards by id, keeping the newer revision of each card. */
export function reconcileChannelCards(
  current: readonly ApprovalCardWire[],
  incoming: readonly ApprovalCardWire[],
): ChannelReconcileResult {
  const incomingById = new Map(incoming.map((card) => [card.id, card]));
  const shrank = current.some((card) => !incomingById.has(card.id));
  if (!shrank) return { approvals: incoming, shrank: false };
  const currentIds = new Set(current.map((card) => card.id));
  const kept = current.map((card) => {
    const next = incomingById.get(card.id);
    return next !== undefined && next.revision >= card.revision ? next : card;
  });
  return { approvals: [...kept, ...incoming.filter((card) => !currentIds.has(card.id))], shrank: true };
}

/** Per-session epochs at the start of a snapshot pass. */
export function captureEpochs(
  state: Readonly<Partial<Record<string, { readonly epoch?: number }>>>,
): Map<string, number> {
  return new Map(Object.entries(state).map(([sessionId, session]) => [sessionId, session?.epoch ?? 0]));
}

/** Whether a session changed (channel frame or answer) since the epochs were captured. */
export function epochMoved(
  captured: ReadonlyMap<string, number>,
  sessionId: string,
  epoch: number | undefined,
): boolean {
  return (captured.get(sessionId) ?? 0) !== (epoch ?? 0);
}

/** A raced pass retries at most this many times in a row; the interval timer covers the rest. */
export const MAX_RACED_SNAPSHOT_RETRIES = 3;
