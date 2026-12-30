import { defineSessionStore } from '@agimon-ai/po-core/native';

import type { VoiceReceipt } from '../../../../../types/voiceReceipt';
import { nativeVoice } from './nativeVoiceController.native';
import { createReceiptStore } from './receiptStore';

export type { VoiceReceiptKind } from '../../../../../types/voiceReceipt';

export const { channel: voiceReceiptChannel, useVoiceReceipt } = createReceiptStore(
  defineSessionStore<VoiceReceipt | undefined>(undefined),
  (id) => {
    const state = nativeVoice.select(nativeVoice.store.state, id);
    return state.live === 'connected' || (state.active && state.phase === 'connected');
  },
  (listener) => nativeVoice.store.subscribe(listener),
);
