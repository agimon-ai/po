import { defineDoc } from '@agimon-ai/po-agent';

/** Session-owned completion messages awaiting durable input admission, never executable work. */
export const CompletionOutboxDoc = defineDoc({
  kind: 'po.delivery.completions',
  checkpointWhen: () => false,
  version: 1,
  scope: 'session',
  initial: () => ({ json: '[]' }),
});

/** Po's inputs held outside pi.inbox: paused inputs, explicitly queued inputs, and abort intent. */
export const HeldQueueDoc = defineDoc({
  kind: 'po.queue.held',
  checkpointWhen: () => false,
  version: 1,
  scope: 'session',
  initial: () => ({ json: '{"revision":0,"paused":false,"held":[]}' }),
});

/** Durable receipt ledger for po.session.delivery@1, committed atomically with HeldQueueDoc. */
export const DeliveryReceiptsDoc = defineDoc({
  kind: 'po.delivery.receipts',
  checkpointWhen: () => false,
  version: 1,
  scope: 'session',
  initial: () => ({ json: '{"receipts":[]}' }),
});

/**
 * Tool calls that end their round once their result lands (po-approval waits, hook blocks with terminate).
 * Persists both copies: `runtime` (directHarnessRuntime scope) and `host` (headless host), reconciled on restart.
 */
export const TerminatingCallsDoc = defineDoc({
  kind: 'po.approval.terminating',
  checkpointWhen: () => false,
  version: 1,
  scope: 'session',
  initial: () => ({ json: '{"runtime":[],"host":[]}' }),
});

/** Messages staged for the next prompt (`nextTurn` delivery). Durable so a restart never drops them (plan P4). */
export const NextTurnDoc = defineDoc({
  kind: 'po.queue.nextturn',
  checkpointWhen: () => false,
  version: 1,
  scope: 'session',
  initial: () => ({ json: '{"messages":[]}' }),
});

/** Internal deliveries awaiting reconcile, keyed by stable requestId. Durable so Stop and restart keep them (plan P4). */
export const InternalDeliveriesDoc = defineDoc({
  kind: 'po.delivery.internal',
  checkpointWhen: () => false,
  version: 1,
  scope: 'session',
  initial: () => ({ json: '{"items":{}}' }),
});

/** Independent of outbox retention: typing cannot evict a retryable next_run receipt. */
export type PromptReceiptRecord = {
  actorKey: string;
  clientRequestId: string;
  receiptId: string;
  intent: 'ordinary_prompt';
  expiresAt: number;
};
export const PromptReceiptsDoc = defineDoc({
  kind: 'po.prompt.receipts',
  checkpointWhen: () => false,
  version: 1,
  scope: 'session',
  initial: () => ({ receipts: [] as PromptReceiptRecord[] }),
});
