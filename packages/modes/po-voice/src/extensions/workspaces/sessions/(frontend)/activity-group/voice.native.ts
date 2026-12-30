import { clientMetadata, defineActivityGroup, poClientMetadataFrom } from '@agimon-ai/po-core/native';
import { MicIcon } from '@agimon-ai/po-native-components';
import { createElement } from 'react';

import { activeNativeLiveSession, nativeVoice } from '../_lib/nativeVoiceController.native';
import { nativeVoiceOwnership } from '../_lib/nativeVoiceWakeStore.native';

function hasCrossSessionOwner(sessionId: string): boolean {
  const liveOwner = activeNativeLiveSession();
  const frame = nativeVoiceOwnership.store.state;
  const parsed = poClientMetadataFrom({ header: clientMetadata() });
  const localDeviceId = parsed.status === 'ok' ? parsed.metadata.deviceId : undefined;
  const ownership = localDeviceId && frame?.deviceId === localDeviceId ? frame : undefined;
  const activeTransfer = ownership?.transfer?.terminalOutcome === null ? ownership.transfer : undefined;
  const sourceSessionId = activeTransfer?.sourceSessionId ?? liveOwner ?? ownership?.activeSessionId ?? undefined;
  return sourceSessionId !== undefined && sourceSessionId !== sessionId && activeTransfer === undefined;
}

export default defineActivityGroup({
  label: (t) => t('voice.activityGroup.label', 'Voice'),
  name: 'voice',
  description: 'Session voice activity and Live connection status. Live Desktop requires separate host-owner approval.',
  keys: 'v e',
  icon: () => createElement(MicIcon),
  statusKey: 'po-voice',
  activeSource: {
    subscribe(listener) {
      const subscriptions = [nativeVoice.store, nativeVoiceOwnership.store].map((source) => source.subscribe(listener));
      return () => {
        for (const subscription of subscriptions) subscription.unsubscribe();
      };
    },
    isActive(sessionId) {
      if (!sessionId) return false;
      const state = nativeVoice.select(nativeVoice.store.state, sessionId);
      if (state.ownershipConflict !== undefined || state.live === 'connected' || state.live === 'connecting') {
        return true;
      }
      return hasCrossSessionOwner(sessionId);
    },
  },
  hideWhenEmpty: true,
  marksBackgroundWork: false,
  placement: 'bottom',
});
