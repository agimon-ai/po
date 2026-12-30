import type { Tx } from '@agimon-ai/po-agent';

import { PromptReceiptsDoc, type PromptReceiptRecord } from './docs';
import { MAX_DELIVERY_RECEIPTS, MAX_DELIVERY_RETENTION_MS } from './index';
import { requireDeliveryActorKey } from './receiptIdentity';

export type PromptReceiptRequest = Pick<PromptReceiptRecord, 'actorKey' | 'clientRequestId'> & {
  expectedRunId?: string;
  /** Host-only generation and authority fence, evaluated inside the admission transaction. */
  permitted?: () => boolean;
  /** Host-only authority checked at every provider send. Never persisted. */
  executionPermitted?: () => boolean;
};
export type OrdinaryReceipt = Pick<PromptReceiptRecord, 'clientRequestId' | 'receiptId' | 'intent'> & {
  status: 'admitted';
};

export function admittedPrompt(clientRequestId: string, receiptId: string): OrdinaryReceipt {
  return { status: 'admitted', intent: 'ordinary_prompt', clientRequestId, receiptId };
}

function validatePromptRequest({ actorKey, clientRequestId }: PromptReceiptRequest) {
  if (!actorKey.startsWith('{') || !clientRequestId.trim()) throw new Error('Invalid prompt receipt identity');
  requireDeliveryActorKey(actorKey);
}

export function lookupPromptReceipt(
  records: readonly PromptReceiptRecord[],
  request: PromptReceiptRequest,
  now: number,
): OrdinaryReceipt | undefined {
  validatePromptRequest(request);
  const { actorKey, clientRequestId } = request;
  const match = records.find(
    (item) =>
      item.intent === 'ordinary_prompt' &&
      item.actorKey === actorKey &&
      item.clientRequestId === clientRequestId &&
      Number.isFinite(item.expiresAt) &&
      item.expiresAt > now,
  );
  if (match && typeof match.receiptId === 'string' && match.receiptId)
    return admittedPrompt(clientRequestId, match.receiptId);
  return undefined;
}

/** A duplicate must roll back the input too. Only a read-only lookup can recover a lost ack. */
export async function recordPromptReceipt(tx: Tx, request: PromptReceiptRequest, receiptId: string) {
  const doc = await tx.doc(PromptReceiptsDoc);
  if (request.permitted && !request.permitted()) throw new Error('Prompt authority changed');
  const now = Date.now();
  if (lookupPromptReceipt(doc.receipts, request, now)) throw new Error('Prompt request already admitted');
  const retained = doc.receipts.filter((item) => item.expiresAt > now).slice(1 - MAX_DELIVERY_RECEIPTS);
  retained.push({
    actorKey: request.actorKey,
    clientRequestId: request.clientRequestId,
    receiptId,
    intent: 'ordinary_prompt',
    expiresAt: now + MAX_DELIVERY_RETENTION_MS,
  });
  doc.receipts = retained;
}
