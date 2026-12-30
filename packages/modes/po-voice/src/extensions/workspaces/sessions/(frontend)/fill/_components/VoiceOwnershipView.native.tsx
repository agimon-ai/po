import { useT } from '@agimon-ai/po-core/native';
import { Badge, Button, Dot, type DotTone, fontOf, ListRow } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { LiveVoiceState } from '../../../../../../types/realtime';
import type { VoiceHandoff } from '../../_lib/voiceHandoff';

export function VoiceDeviceRows({ handoff }: { handoff: VoiceHandoff }) {
  const t = useT();
  return (
    <>
      {handoff.devices.map((device) => {
        const selected = device.registrationId === handoff.selected?.registrationId;
        const detail =
          device.logicalDeviceId === handoff.localDeviceId
            ? t('voice.ui.thisDevice', 'This device')
            : t('voice.ui.online', 'Online');
        return (
          <ListRow
            key={device.registrationId}
            title={device.label}
            selected={selected}
            description={selected ? t('voice.ui.selectedDevice', '{detail} · Selected', { detail }) : detail}
            disclosure={false}
            disabled={handoff.pending || !!handoff.transfer}
            onPress={() => handoff.select(device)}
          />
        );
      })}
    </>
  );
}

export function VoiceMoveControls({ handoff, hostLabel }: { handoff: VoiceHandoff; hostLabel?: string }) {
  const t = useT();
  const { selected, mode, sourceLabel, targetLabel, muted, move, pending, error } = handoff;
  const live = mode === 'live';
  const here = selected?.logicalDeviceId === handoff.localDeviceId;
  const destination = selected?.label ?? '';
  return (
    <View style={styles.devices}>
      <ListRow
        title={[hostLabel, t('voice.ui.authorizedHost', 'Authorized host')].filter(Boolean).join(' · ')}
        description={[
          live ? t('voice.ui.live', 'Live') : t('voice.ui.dailyWorkMode', 'Daily Work'),
          sourceLabel,
          muted && t('voice.ui.muted', 'Muted'),
        ]
          .filter(Boolean)
          .join(' · ')}
      />
      <ListRow
        title={
          targetLabel
            ? t('voice.ui.moveToSession', 'Move to {target}', { target: targetLabel })
            : t('voice.ui.moveHere', 'Move to this session')
        }
        description={t('voice.ui.browseMuted', 'Choose a device. Browsing won’t move Voice or unmute your mic.')}
      />
      <VoiceDeviceRows handoff={handoff} />
      <Button
        variant="primary"
        size="card"
        style={styles.actionButton}
        disabled={!selected || !move || pending}
        onPress={move}
      >
        {pending
          ? t('voice.ui.moveRequested', 'Move requested')
          : !selected
            ? t('voice.ui.chooseDestination', 'Choose a device')
            : live
              ? here
                ? t('voice.ui.routeHere', 'Route Live here')
                : t('voice.ui.routeDestination', 'Route Live to {destination}', { destination })
              : here
                ? t('voice.ui.moveHereDaily', 'Move Daily Work here')
                : t('voice.ui.moveDestination', 'Move Daily Work to {destination}', { destination })}
      </Button>
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {t('voice.ui.voiceControlRequestFailed', 'Voice control request failed.')}
        </Text>
      ) : null}
    </View>
  );
}

export type NativeOwnershipState = 'conflict' | 'stale' | 'standby' | 'live';

function resolveLivePresentationCopy(
  t: ReturnType<typeof useT>,
  params: {
    deviceName: string;
    media?: LiveVoiceState['media'];
    speech?: LiveVoiceState['speech'];
    delegation?: LiveVoiceState['delegation'];
    muted?: boolean;
  },
): {
  tone: DotTone;
  pulse: boolean;
  label: string;
  detail: string;
  badge?: string;
  badgeTone?: 'green' | 'magenta' | 'yellow' | 'neutral';
} {
  const { deviceName, media, speech, delegation, muted } = params;
  if (delegation === 'awaiting-approval') {
    return {
      tone: 'magenta',
      pulse: false,
      label: t('voice.ui.approvalNeeded', 'Approval needed'),
      detail: t('voice.ui.reviewInAppBeforeContinuing', 'Review in the app before Po continues.'),
      badge: t('voice.ui.appOnly', 'App only'),
      badgeTone: 'magenta',
    };
  }
  if (media === 'failed' || delegation === 'failed') {
    return {
      tone: 'red',
      pulse: false,
      label: t('voice.ui.liveDisconnected', 'Live disconnected'),
      detail: t('voice.ui.providerDidNotRespond', 'Provider did not respond. Try again when ready.'),
    };
  }
  if (media === 'recovering') {
    return {
      tone: 'yellow',
      pulse: false,
      label: t('voice.ui.reconnecting', 'Reconnecting'),
      detail: t('voice.ui.restoringAudioRoute', 'Restoring audio route without resending work.'),
      badge: t('voice.ui.connecting', 'Connecting'),
      badgeTone: 'yellow',
    };
  }
  if (media === 'connecting') {
    return {
      tone: 'yellow',
      pulse: false,
      label: t('voice.ui.connectingLive', 'Connecting Live'),
      detail: t('voice.ui.waitingForAudioAndAck', 'Waiting for audio and session acknowledgement.'),
      badge: t('voice.ui.connecting', 'Connecting'),
      badgeTone: 'yellow',
    };
  }
  if (delegation === 'working' || delegation === 'admitting') {
    return {
      tone: 'green',
      pulse: true,
      label: t('voice.ui.workingInSession', 'Working in session'),
      detail: t('voice.ui.delegatedWorkRunning', 'Po is working on your request in this session.'),
      badge: t('voice.ui.delegating', 'Delegating'),
      badgeTone: 'green',
    };
  }
  if (speech === 'interrupted') {
    return {
      tone: 'yellow',
      pulse: false,
      label: t('voice.ui.interruptedTitle', 'Interrupted'),
      detail: t('voice.ui.speechStoppedReady', 'Speech stopped. Ready for your next turn.'),
    };
  }
  if (speech === 'speaking') {
    return {
      tone: 'cyan',
      pulse: false,
      label: t('voice.ui.speaking', 'Speaking'),
      detail: t('voice.ui.answeringAloud', 'Po is answering aloud.'),
    };
  }
  if (speech === 'muted' || muted) {
    return {
      tone: 'muted',
      pulse: false,
      label: t('voice.ui.muted', 'Muted'),
      detail: t(
        'voice.ui.deviceMicrophoneMuted',
        '{device} · Microphone muted. Other devices can run their own Live conversations separately.',
        { device: deviceName },
      ),
    };
  }
  if (speech === 'listening' && media === 'connected') {
    return {
      tone: 'green',
      pulse: true,
      label: t('voice.ui.listeningTitle', 'Listening'),
      detail: t(
        'voice.ui.deviceMicrophoneLive',
        '{device} · Microphone live. Other devices can run their own Live conversations separately.',
        { device: deviceName },
      ),
      badge: t('voice.ui.thisSession', 'This session'),
      badgeTone: 'green',
    };
  }
  return {
    tone: 'cyan',
    pulse: false,
    label: t('voice.ui.liveOnThisDevice', 'Live on this device'),
    detail: t(
      'voice.ui.deviceMicrophoneLive',
      '{device} · Microphone live. Other devices can run their own Live conversations separately.',
      { device: deviceName },
    ),
  };
}

export function VoiceOwnershipView({
  state,
  owner,
  deviceName,
  pending,
  muted,
  media,
  speech,
  delegation,
  caption,
  onTakeOver,
  onMute,
  onEnd,
  error,
}: {
  state: NativeOwnershipState;
  owner?: string;
  deviceName: string;
  pending?: boolean;
  muted?: boolean;
  media?: LiveVoiceState['media'];
  speech?: LiveVoiceState['speech'];
  delegation?: LiveVoiceState['delegation'];
  caption?: string;
  onTakeOver?: () => void;
  onMute?: () => void;
  onEnd?: () => void;
  error?: string;
}) {
  const t = useT();
  const liveCopy =
    state === 'live' ? resolveLivePresentationCopy(t, { deviceName, media, speech, delegation, muted }) : undefined;
  const tone: DotTone = liveCopy?.tone ?? (state === 'standby' ? 'muted' : 'magenta');
  const label =
    liveCopy?.label ??
    (state === 'standby'
      ? t('voice.ui.voiceIsOnStandby', 'Voice is on standby')
      : t('voice.ui.voiceOwner', 'Voice is active on {owner}', {
          owner: owner ?? t('voice.ui.anotherDevice', 'another device'),
        }));
  const detail =
    liveCopy?.detail ??
    (state === 'standby'
      ? t(
          'voice.ui.anotherWindowOnThisDeviceIsUsingVoiceThisWindowIsNotListening',
          'Another window on this device is using voice. This window is not listening.',
        )
      : state === 'stale'
        ? t(
            'voice.ui.voiceMoved',
            'Voice moved since you last checked. Take over from {owner} whenever you are ready.',
            { owner: owner ?? t('voice.ui.anotherDevice', 'another device') },
          )
        : t(
            'voice.ui.thisDeviceIsNotListeningYouCanMoveThisSessionSVoiceHereWheneverYouAreReady',
            'This device is not listening. You can move this session’s voice here whenever you are ready.',
          ));
  const isConnecting = state === 'live' && media === 'connecting';
  return (
    <View style={styles.card}>
      <View style={styles.line} accessibilityLiveRegion="polite">
        <Dot tone={tone} pulse={liveCopy?.pulse === true} />
        <Text style={styles.label}>{label}</Text>
        {liveCopy?.badge ? (
          <Badge size="xs" tone={liveCopy.badgeTone ?? 'green'}>
            {liveCopy.badge}
          </Badge>
        ) : null}
      </View>
      <Text style={styles.detail}>{detail}</Text>
      {state === 'live' && caption ? (
        <Text style={styles.caption} numberOfLines={3} accessibilityLiveRegion="polite">
          {caption}
        </Text>
      ) : null}
      {(state === 'conflict' || state === 'stale') && onTakeOver ? (
        <Button variant="secondary" size="card" style={styles.actionButton} disabled={pending} onPress={onTakeOver}>
          {t('voice.ui.takeOver', 'Take over')}
        </Button>
      ) : state === 'live' ? (
        <>
          <View style={styles.actions}>
            {isConnecting ? null : (
              <Button variant="subtle" size="card" style={styles.actionButton} disabled={pending} onPress={onMute}>
                {muted ? t('voice.ui.unmute', 'Unmute') : t('voice.ui.mute', 'Mute')}
              </Button>
            )}
            <Button variant="subtle" size="card" style={styles.actionButton} disabled={pending} onPress={onEnd}>
              {isConnecting
                ? t('voice.ui.cancel', 'Cancel')
                : t('voice.ui.endLiveOnThisDevice', 'End Live on this device')}
            </Button>
          </View>
          <Text style={styles.detail}>
            {t(
              'voice.ui.eachDeviceSLiveConversationIsBilledSeparately',
              'Each device’s Live conversation is billed separately.',
            )}
          </Text>
        </>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {t('voice.ui.voiceControlRequestFailed', 'Voice control request failed.')}
        </Text>
      ) : null}
    </View>
  );
}
const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  devices: { gap: theme.spacing(3) },
  error: {
    color: theme.colors.red,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  card: { gap: theme.spacing(2) },
  line: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  label: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontWeight: theme.fontWeight.semibold,
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.hi,
  },
  detail: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  caption: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.text,
    paddingLeft: theme.spacing(2.5),
    borderLeftWidth: 2,
    borderLeftColor: theme.colors.cyan,
  },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
  actionButton: { minHeight: 44 },
}));
