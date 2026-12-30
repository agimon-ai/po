import { useT } from '@agimon-ai/po-core/native';
import { clientMetadata, poClientMetadataFrom, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { useCallback, useSyncExternalStore } from 'react';

import {
  controlNativeVoice,
  endNativeVoice,
  nativeVoice,
  takeOverNativeVoice,
} from '../../_lib/nativeVoiceController.native';
import { nativeVoiceLiveCaption } from '../../_lib/nativeVoiceWakeStore.native';
import { useVoiceHandoff } from '../../_lib/useVoiceHandoff.native';
import type { VoiceHandoff } from '../../_lib/voiceHandoff';
import { deriveLiveVoicePresentation } from '../_lib/voiceActivityView';
import { VoiceMoveControls, VoiceOwnershipView } from './VoiceOwnershipView.native';

export function VoiceOwnershipSection(props: WebPluginSlotProps) {
  const handoff = useVoiceHandoff(props.sessionId);
  return <VoiceOwnershipContent {...props} handoff={handoff} />;
}

export function VoiceOwnershipContent({
  sessionId,
  spaceTransport,
  handoff,
}: WebPluginSlotProps & { handoff: VoiceHandoff }) {
  const t = useT();
  const subscribe = useCallback((listener: () => void) => {
    const subscription = nativeVoice.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  const subscribeCaption = useCallback((listener: () => void) => {
    const subscription = nativeVoiceLiveCaption.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  const state = useSyncExternalStore(subscribe, () => nativeVoice.select(nativeVoice.store.state, sessionId));
  const captionState = useSyncExternalStore(subscribeCaption, () => nativeVoiceLiveCaption.store.state);
  const parsed = poClientMetadataFrom({ header: clientMetadata() });
  const local = parsed.status === 'ok' ? parsed.metadata : undefined;
  const conflict = state.ownershipConflict;
  const live = state.live === 'connected' || state.live === 'connecting';
  if (!sessionId) return null;
  if (
    handoff.mode &&
    handoff.sourceSessionId &&
    handoff.sourceSessionId !== sessionId &&
    handoff.devices.length &&
    (!handoff.transfer || handoff.transfer.terminalOutcome)
  )
    return <VoiceMoveControls handoff={handoff} hostLabel={spaceTransport?.hostLabel} />;
  if (!conflict && !live) return null;
  const presentation = deriveLiveVoicePresentation({
    viewedSessionId: sessionId,
    routeOwnerSessionId: live ? sessionId : (handoff.sourceSessionId ?? null),
    routeReportsLive: live,
    browserState: live
      ? {
          sessionId,
          phase: state.live === 'connected' ? 'connected' : 'connecting',
          ...(state.realtime ? { realtime: state.realtime } : {}),
        }
      : conflict
        ? { sessionId, phase: 'conflict' }
        : undefined,
    transferring: Boolean(handoff.transfer && !handoff.transfer.terminalOutcome),
    captionState,
  });
  return (
    <VoiceOwnershipView
      state={
        live
          ? 'live'
          : conflict?.owner.deviceId === local?.deviceId
            ? 'standby'
            : state.staleConflict
              ? 'stale'
              : 'conflict'
      }
      owner={conflict?.owner.deviceName}
      deviceName={local?.deviceName ?? t('voice.ui.thisDevice', 'This device')}
      pending={state.pending}
      muted={state.muted}
      media={presentation.media}
      speech={presentation.speech}
      delegation={presentation.delegation}
      caption={presentation.ownership === 'this-session' ? presentation.caption : undefined}
      error={state.error}
      onTakeOver={
        conflict && local && conflict.owner.deviceId !== local.deviceId
          ? () => void takeOverNativeVoice(sessionId)
          : undefined
      }
      onMute={() => void controlNativeVoice(sessionId, state.muted ? 'unmute' : 'mute')}
      onEnd={() => void endNativeVoice(sessionId)}
    />
  );
}
