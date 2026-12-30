import { clientMetadata, poClientMetadataFrom } from '@agimon-ai/po-core/native';
import { useSyncExternalStore } from 'react';

import { voice } from '../../../../../../generated/client.native';
import { activeNativeLiveSession, nativeVoice } from './nativeVoiceController.native';
import { nativeDeviceSelection, nativeVoiceOwnership } from './nativeVoiceWakeStore.native';
import { useHandoffState } from './voiceHandoff';

function watchOwnership(listener: () => void) {
  const subscription = nativeVoiceOwnership.store.subscribe(listener);
  return () => subscription.unsubscribe();
}

function watchLive(listener: () => void) {
  const subscription = nativeVoice.store.subscribe(listener);
  return () => subscription.unsubscribe();
}

export function useVoiceHandoff(sessionId: string | null) {
  const frame = useSyncExternalStore(watchOwnership, () => nativeVoiceOwnership.store.state);
  const live = useSyncExternalStore(watchLive, activeNativeLiveSession);
  const parsed = poClientMetadataFrom({ header: clientMetadata() });
  const localDeviceId = parsed.status === 'ok' ? parsed.metadata.deviceId : undefined;
  const localDeviceLabel = parsed.status === 'ok' ? parsed.metadata.deviceName : undefined;
  return useHandoffState(voice, sessionId, frame, nativeDeviceSelection, localDeviceId, localDeviceLabel, live);
}
