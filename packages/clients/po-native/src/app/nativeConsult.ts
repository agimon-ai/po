import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { SessionConsultRef } from '@agimon-ai/po-core/sessionProtocol';
import { createComposerRequestId } from '@agimon-ai/po-web-dashboard/core';

import type { NativeDraftScope } from '../services/nativeComposerDrafts';

type Key = Parameters<SessionConsultRef['lookupConsultReceipt']>[0];
type Receipt = Awaited<ReturnType<SessionConsultRef['lookupConsultReceipt']>>;
type Pending = { key: Key; submitting: boolean; checked?: boolean; receipt?: Receipt };
// Retain only the lookup key across sheet dismissal and reconnect, never the question.
const pending = new Map<string, Pending>();
export function nativeConsult(
  ref: SessionConsultRef,
  scope: NativeDraftScope,
  active: () => boolean,
  publish: () => void,
) {
  const { hostId, workspaceId, sessionId, accountKey, audienceRevision, participationRevision } = scope;
  const id = JSON.stringify([hostId, workspaceId, sessionId, accountKey.userId, accountKey.orgId, audienceRevision]);
  for (const [name, item] of pending) if (item.key.expiresAt <= Date.now()) pending.delete(name);
  const current = () => pending.get(id);
  const update = (item: Pending, receipt?: Receipt) => {
    if (!active() || current() !== item) return;
    item.receipt = receipt;
    publish();
  };
  const canReset = () => {
    const item = current();
    const status = item?.receipt?.status;
    return (
      !!status && status !== 'running' && status !== 'queued' && (status !== 'interrupted' || item?.checked === true)
    );
  };
  const check = async () => {
    const item = current();
    if (!item || !active()) return;
    try {
      const result = await ref.lookupConsultReceipt(item.key);
      if (result.status === 'not_seen' && item.submitting) return;
      if (!item.receipt || ['queued', 'running', 'not_seen', 'interrupted'].includes(item.receipt.status)) {
        item.checked = true;
        update(item, result);
      }
    } catch {
      publish();
    }
  };
  return {
    status: current()?.receipt?.status ?? (current() ? ('unknown' as const) : undefined),
    check,
    canReset: canReset(),
    async ask(targetProfileId: string, targetProfileVersion: string, message: string) {
      if (
        !active() ||
        current() ||
        !message.trim() ||
        message.length > 16384 ||
        !targetProfileId.trim() ||
        !targetProfileVersion.trim()
      )
        return;
      const clientRequestId = createComposerRequestId();
      const expiresAt = Date.now() + 3600000;
      const item: Pending = { submitting: true, key: { clientRequestId, expiresAt } };
      pending.set(id, item);
      publish();
      const payloadDigest = sha256(
        JSON.stringify([
          sessionId,
          clientRequestId,
          expiresAt,
          audienceRevision,
          participationRevision,
          'consult',
          targetProfileId,
          targetProfileVersion,
          message,
          [],
        ]),
      );
      try {
        update(
          item,
          await ref.consultProfileOnce({
            ...item.key,
            audienceRevision,
            participationRevision,
            targetProfileId,
            targetProfileVersion,
            message,
            assistantTurnIds: [],
            payloadDigest,
          }),
        );
      } catch {
        item.submitting = false;
        if (current() === item) await check();
      }
      item.submitting = false;
    },
    async cancel() {
      const item = current();
      const receipt = item?.receipt;
      if (!active() || !item || !receipt || (receipt.status !== 'queued' && receipt.status !== 'running')) return;
      try {
        update(item, await ref.cancelConsult({ operationId: receipt.operationId }));
      } catch {
        await check();
      }
    },
    reset() {
      if (!active() || !canReset()) return;
      pending.delete(id);
      publish();
    },
  };
}
