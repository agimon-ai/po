import { Effect } from 'effect';

import type { PoApprovalGrantKey, PoApprovalService } from '../../schemas/approval';
import { runPoBoundaryPromise } from '../../schemas/effectBoundary';

export interface ApprovalSettlementObserver<T> {
  readonly service: PoApprovalService;
  readonly keys: readonly (PoApprovalGrantKey & { readonly approvalId: string })[];
  readonly liveFenceId: string;
  readonly firstDeadlineAt: number;
  readonly signal: AbortSignal;
  readonly revalidate: () => Promise<boolean>;
  readonly dispatch: (receipt: object) => Promise<T>;
}

// Never expose a reusable spent-grant predicate. The original adapter gets one
// in-process retry during dispatch, bound to the exact session, fence and hook.
const retries = new WeakMap<
  object,
  { service: PoApprovalService; keys: readonly PoApprovalGrantKey[]; liveFenceId: string; firstDeadlineAt: number }
>();
export function consumeLiveRetry(
  receipt: object,
  service: PoApprovalService | undefined,
  key: PoApprovalGrantKey,
  liveFenceId: string,
  firstDeadlineAt: number,
) {
  const retry = retries.get(receipt);
  retries.delete(receipt);
  if (
    !retry ||
    retry.service !== service ||
    retry.liveFenceId !== liveFenceId ||
    retry.firstDeadlineAt !== firstDeadlineAt ||
    retry.keys.length !== 1
  )
    return false;
  const spent = retry.keys[0]!;
  return (
    spent.sessionId === key.sessionId &&
    spent.owner === key.owner &&
    spent.operationName === key.operationName &&
    spent.pin === key.pin
  );
}

/** A change notification is only a wakeup. The durable grant, never the decision alone, authorizes dispatch. */
export async function observeApprovalSettlement<T>(
  observer: ApprovalSettlementObserver<T>,
): Promise<{ status: 'active'; result: T } | { status: 'uncertain' | 'cancelled' }> {
  const { service, liveFenceId, firstDeadlineAt, signal, revalidate, dispatch } = observer;
  const keys = observer.keys.map((key) => ({ ...key }));
  const valid = () => !signal.aborted && Date.now() < firstDeadlineAt;
  const cancelled = { status: 'cancelled' } as const;
  const uncertain = { status: 'uncertain' } as const;
  if (
    !liveFenceId.trim() ||
    !keys.length ||
    !Number.isSafeInteger(firstDeadlineAt) ||
    firstDeadlineAt > Date.now() + 60_000 ||
    new Set(keys.map((key) => key.approvalId)).size !== keys.length ||
    keys.some((key) => !key.approvalId)
  )
    return cancelled;
  const receipt = Object.freeze({});
  let spending = false;
  let wake: (() => void) | undefined;
  let version = 0;
  const notify = () => {
    version++;
    wake?.();
  };
  signal.addEventListener('abort', notify, { once: true });
  let unsubscribe: (() => void) | undefined;
  const settle = async (): Promise<{ status: 'active'; result: T } | { status: 'uncertain' | 'cancelled' }> => {
    if (
      !service.grantDecisionStatus ||
      !service.decisionStatus ||
      !service.commitHookGrants ||
      !service.markLiveSettlementDelivered ||
      !service.expireHookGrantsByApprovalIds ||
      !service.listDecisions ||
      !service.withdraw
    )
      return cancelled;
    unsubscribe = service.onChanged?.(notify);
    while (valid()) {
      const before = version;
      let ready = true;
      for (const key of keys) {
        const status = await service.grantDecisionStatus(key.approvalId);
        const decision = await service.decisionStatus(key.approvalId);
        if (
          decision?.liveFenceId !== liveFenceId ||
          decision.liveExpiresAt !== firstDeadlineAt ||
          decision.operation.kind !== 'grant' ||
          decision.operation.name !== key.operationName ||
          decision.requirement !== 'human'
        )
          return cancelled;
        if (status === 'spent' || status === 'uncertain') return uncertain;
        if (status === 'approved' || status === 'pending') {
          ready = false;
          continue;
        }
        if (
          status !== 'minted' ||
          decision.state !== 'succeeded' ||
          decision.deliveredAt !== undefined ||
          decision.decidedBy !== 'host:owner' ||
          (decision.decidedChannel !== 'web' && decision.decidedChannel !== 'phone')
        )
          return cancelled;
      }
      if (ready) break;
      if (version === before && valid())
        await runPoBoundaryPromise(
          Effect.callback<void>((resume) => {
            const timer = setTimeout(
              () => {
                wake = undefined;
                resume(Effect.void);
              },
              Math.min(1000, firstDeadlineAt - Date.now()),
            );
            wake = () => {
              wake = undefined;
              clearTimeout(timer);
              resume(Effect.void);
            };
            return Effect.sync(() => {
              wake = undefined;
              clearTimeout(timer);
            });
          }),
        );
    }
    if (!valid() || !(await revalidate()) || !valid()) return cancelled;
    spending = true;
    if (!(await service.commitHookGrants(keys, { requireInteractiveOwner: true }))) return cancelled;
    if (!valid() || !(await revalidate()) || !valid()) return uncertain;
    retries.set(receipt, { service, keys, liveFenceId, firstDeadlineAt });
    const result = await dispatch(receipt);
    retries.delete(receipt);
    if (!valid()) return uncertain;
    for (const key of keys) if (!(await service.markLiveSettlementDelivered(key.approvalId))) return uncertain;
    return { status: 'active', result };
  };
  const cleanup = async () => {
    retries.delete(receipt);
    signal.removeEventListener('abort', notify);
    unsubscribe?.();
    const siblings =
      (await service.listDecisions?.({ operationKind: 'grant' }))?.filter((row) => row.liveFenceId === liveFenceId) ??
      [];
    await service.expireHookGrantsByApprovalIds?.(siblings.map((row) => row.approvalId));
    for (const row of siblings) if (row.state === 'pending') await service.withdraw?.(row.approvalId);
  };
  try {
    return await settle().finally(cleanup);
  } catch {
    return spending ? uncertain : cancelled;
  }
}
