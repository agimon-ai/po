import type { SessionStore } from '@agimon-ai/po-core/web';
import { useSyncExternalStore } from 'react';

import {
  VOICE_RECEIPT_TYPE,
  newerVoiceReceipt,
  parseVoiceReceipt,
  type VoiceReceipt,
  type VoiceReceiptKind,
} from '../../../../../types/voiceReceipt';

export function createReceiptStore(
  receipts: SessionStore<VoiceReceipt | undefined>,
  connected: (id: string) => boolean,
  watchMedia: (listener: () => void) => { unsubscribe(): void },
) {
  const subscribe = (listener: () => void) => {
    const subscription = receipts.store.subscribe(listener);
    return () => subscription.unsubscribe();
  };
  let watching: ReturnType<typeof watchMedia> | undefined;
  // Only an undisplayed snapshot can become visible without a newer revision.
  const pending = new Map<string, VoiceReceipt>();
  function reconcile(id: string, payload?: VoiceReceipt) {
    receipts.update(id, (current) => {
      const fresh = payload && newerVoiceReceipt(current, payload);
      const next = fresh ? payload : pending.get(id);
      if (!next) return current?.kind && !connected(id) ? { ...current, kind: null } : current;
      if (next.kind && !connected(id)) {
        if (!fresh) return current;
        pending.set(id, next);
        return { ...next, kind: null };
      }
      pending.delete(id);
      return next;
    });
  }
  function mediaChanged() {
    for (const id of Object.keys(receipts.store.state)) reconcile(id);
  }
  return {
    channel: {
      channel: VOICE_RECEIPT_TYPE,
      parse: parseVoiceReceipt,
      apply(sessionId: string, payload: VoiceReceipt) {
        watching ??= watchMedia(mediaChanged);
        reconcile(sessionId, payload);
      },
      drop(sessionId: string) {
        pending.delete(sessionId);
        receipts.drop(sessionId);
        if (!Object.keys(receipts.store.state).length) {
          watching?.unsubscribe();
          watching = undefined;
        }
      },
    },
    useVoiceReceipt(this: void, sessionId: string | null | undefined): VoiceReceiptKind | undefined {
      const read = () => receipts.select(receipts.store.state, sessionId ?? null)?.kind ?? undefined;
      return useSyncExternalStore(subscribe, read, () => undefined);
    },
  };
}
