import { defineSessionStore } from '@agimon-ai/po-core/web';

import type { VoiceReceipt } from '../../../../../types/voiceReceipt';
import { createReceiptStore } from './receiptStore';
import { voiceMediaBrowserState } from './voiceMediaWakeStore';

export type { VoiceReceiptKind } from '../../../../../types/voiceReceipt';

// Channel and fill entries can be bundled independently in the same page.
declare global {
  var __poVoiceReceiptsV1: ReturnType<typeof createReceiptStore> | undefined;
}

export const { channel: voiceReceiptChannel, useVoiceReceipt } = (globalThis.__poVoiceReceiptsV1 ??= createReceiptStore(
  defineSessionStore<VoiceReceipt | undefined>(undefined),
  (id) => {
    const state = voiceMediaBrowserState.store.state;
    return (
      state?.phase === 'connected' &&
      (state.sessionId === id || state.sessionId === null) &&
      (!state.realtime || state.realtime.connection === 'connected')
    );
  },
  (listener) => voiceMediaBrowserState.store.subscribe(listener),
));
