import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Button,
  Dot,
  type DotTone,
  fontOf,
  ListRow,
  SegmentedControl,
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  Spinner,
  AudioLinesIcon,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { type ReactNode, useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { VoiceReceiptKind } from '../../../../../../types/voiceReceipt';
import {
  controlNativeVoice,
  dismissNativeVoiceResult,
  endNativeVoice,
  refreshNativeLiveStatus,
  nativeVoice,
  type NativeVoiceMode,
  readNativeVoiceStatus,
  startNativeVoice,
  switchNativeVoice,
} from '../../_lib/nativeVoiceController.native';
import { nativeVoiceLiveCaption } from '../../_lib/nativeVoiceWakeStore.native';
import { useVoiceHandoff } from '../../_lib/useVoiceHandoff.native';
import type { VoiceHandoff } from '../../_lib/voiceHandoff';
import { warnVoiceFrontend } from '../../_lib/voiceLogger';
import { useVoiceReceipt } from '../../_lib/voiceReceipt.native';
import { deriveLiveVoicePresentation, voiceActivityView } from '../_lib/voiceActivityView';
import { VoiceComposerMic } from './VoiceComposerMic.native';
import { VoiceOwnershipContent } from './VoiceOwnershipSection.native';

export type WaveState = 'off' | 'connecting' | 'on' | 'muted';

const modes = (t: ReturnType<typeof useT>): ReadonlyArray<{ mode: NativeVoiceMode; title: string; detail: string }> => [
  {
    mode: 'live',
    title: t('voice.controls.Live', 'Live'),
    detail: t(
      'voice.controls.TalkbackandforthPostilldoestheworkinthissession',
      'Talk back and forth. Po still does the work in this session.',
    ),
  },
  {
    mode: 'legacy',
    title: t('voice.controls.Dailywork', 'Daily work'),
    detail: t(
      'voice.controls.SayarequestPotranscribesitonyourcomputerandnarratesasitworks',
      'Say a request. Po transcribes it on your computer and narrates as it works.',
    ),
  },
];
const modeOptions = (t: ReturnType<typeof useT>) =>
  [
    { value: 'legacy', label: t('voice.controls.Dailywork', 'Daily work') },
    { value: 'live', label: t('voice.controls.Live', 'Live') },
  ] as const;

const waveLabels = (t: ReturnType<typeof useT>): Record<WaveState, string> => ({
  off: t('voice.controls.Startvoice', 'Start voice'),
  connecting: t('voice.controls.Voiceconnecting', 'Voice connecting'),
  on: t('voice.controls.VoicelisteningTaptomute', 'Voice listening. Tap to mute'),
  muted: t('voice.controls.VoicemutedTaptounmute', 'Voice muted. Tap to unmute'),
});

/** The composer's voice action: a tap starts or mutes, a long press opens End voice. */
export function VoiceWaveView({
  state,
  onPress,
  onLongPress,
  moving,
}: {
  state: WaveState;
  onPress?: () => void;
  onLongPress?: () => void;
  moving?: boolean;
}) {
  const t = useT();
  if (!moving && state === 'connecting') return <Spinner label={t('voice.ui.connecting', 'Connecting')} />;
  return (
    <Button
      variant="ghost"
      size="md"
      onPress={onPress}
      onLongPress={state === 'off' ? undefined : onLongPress}
      accessibilityLabel={moving ? t('voice.ui.reviewMove', 'Review Voice move') : waveLabels(t)[state]}
      accessibilityHint={
        moving || state === 'off' ? undefined : t('voice.controls.longPress', 'Long press for End voice.')
      }
    >
      <View>
        <AudioLinesIcon size={18} color={state === 'on' ? 'green' : state === 'muted' ? 'faint' : undefined} />
        {state === 'off' ? null : (
          <View style={styles.pulse}>
            <Dot tone={state === 'on' ? 'green' : 'neutral'} size="sm" pulse={state === 'on'} />
          </View>
        )}
      </View>
    </Button>
  );
}

/** What the wave opens while voice is off: pick a mode, which starts it. */
export function VoiceStartSheet({
  open,
  onOpenChange,
  onPick,
  signIn = false,
  failure,
  onSignIn,
  ownership,
  preflight,
}: {
  ownership?: ReactNode;
  preflight?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onPick?: (mode: NativeVoiceMode) => void;
  /** Live was picked without the ChatGPT sign-in it needs. */
  signIn?: boolean;
  failure?: string;
  onSignIn?: () => void;
}) {
  const t = useT();
  return (
    <Sheet open={open} defaultOpen={open === undefined} onOpenChange={onOpenChange}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>{t('voice.ui.voiceLowercase', 'Voice')}</SheetTitle>
          <SheetDescription>
            {t('voice.ui.pickHowToTalkItStartsRightAway', 'Pick how to talk. It starts right away.')}
          </SheetDescription>
        </SheetHeader>
        <SheetBody style={styles.body}>
          {ownership}
          {preflight}
          {modes(t).map(({ mode, title, detail }) => (
            <ListRow key={mode} title={title} description={detail} disclosure={false} onPress={() => onPick?.(mode)} />
          ))}
          {signIn ? (
            <View style={styles.ask}>
              <Text style={styles.askText}>
                {t(
                  'voice.ui.liveUsesYourCodexSignIn',
                  'Live uses your OpenAI Codex sign-in. Sign in whenever you are ready.',
                )}
              </Text>
              <Button variant="outline" size="card" onPress={onSignIn}>
                {t('voice.ui.signIn', 'Sign in')}
              </Button>
            </View>
          ) : null}
          {failure ? (
            <Text accessibilityRole="alert" style={styles.failure}>
              {failure}
            </Text>
          ) : null}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

export interface VoiceEndState {
  mode: NativeVoiceMode;
  modeDisabled?: boolean;
  status: string;
  tone: DotTone;
  /** Owner-scoped ephemeral caption for active Live sessions. */
  caption?: string;
  /** Voice is on but no device is capturing, so this phone offers its microphone. */
  micOff?: boolean;
  /** Live was picked without the ChatGPT sign-in it needs. */
  signIn?: boolean;
  failure?: string;
}

/** What a long press on the wave opens while voice is on: where it stands, the mode, and End voice. */
export function VoiceEndSheet({
  state,
  open,
  onOpenChange,
  onModeChange,
  onEnd,
  onUseMic,
  onSignIn,
  ownership,
  preflight,
}: {
  ownership?: ReactNode;
  preflight?: ReactNode;
  state: VoiceEndState;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onModeChange?: (mode: NativeVoiceMode) => void;
  onEnd?: () => void;
  onUseMic?: () => void;
  onSignIn?: () => void;
}) {
  const t = useT();
  return (
    <Sheet open={open} defaultOpen={open === undefined} onOpenChange={onOpenChange}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>{t('voice.ui.voiceLowercase', 'Voice')}</SheetTitle>
        </SheetHeader>
        <SheetBody style={styles.body}>
          {ownership}
          {preflight}
          <View style={styles.statusRow}>
            <Dot tone={state.tone} size="md" pulse={state.tone === 'green'} />
            <View style={styles.statusText}>
              <Text style={styles.statusTitle}>{state.status}</Text>
              <SheetDescription>
                {t('voice.ui.tapTheWaveToMuteOrUnmute', 'Tap the wave to mute or unmute.')}
              </SheetDescription>
            </View>
          </View>
          {state.caption ? (
            <Text style={styles.caption} numberOfLines={3} accessibilityLiveRegion="polite">
              {state.caption}
            </Text>
          ) : null}
          <SegmentedControl
            accessibilityLabel={t('voice.ui.voiceMode', 'Voice mode')}
            options={modeOptions(t)}
            value={state.mode}
            onValueChange={(mode) => onModeChange?.(mode as NativeVoiceMode)}
            disabled={state.modeDisabled}
          />
          {state.micOff ? (
            <View style={styles.ask}>
              <Text style={styles.askText}>
                {t(
                  'voice.ui.voiceIsOnButNoMicrophoneIsListeningUseThisPhoneWheneverYouAreReady',
                  'Voice is on, but no microphone is listening. Use this phone whenever you are ready.',
                )}
              </Text>
              <Button variant="secondary" size="sm" onPress={onUseMic}>
                {t('voice.ui.useThisPhoneSMic', "Use this phone's mic")}
              </Button>
            </View>
          ) : null}
          {state.signIn ? (
            <View style={styles.ask}>
              <Text style={styles.askText}>
                {t(
                  'voice.ui.liveUsesYourCodexSignIn',
                  'Live uses your OpenAI Codex sign-in. Sign in whenever you are ready.',
                )}
              </Text>
              <Button variant="outline" size="card" onPress={onSignIn}>
                {t('voice.ui.signIn', 'Sign in')}
              </Button>
            </View>
          ) : null}
          {state.failure ? (
            <Text accessibilityRole="alert" style={styles.failure}>
              {state.failure}
            </Text>
          ) : null}
        </SheetBody>
        <SheetFooter>
          <Button variant="outline" size="lg" onPress={onEnd}>
            {t('voice.ui.endVoice', 'End voice')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

export function VoiceTransferSheet({
  handoff,
  sourceDeviceLabel,
  toolLabel,
  onOpenChange,
}: {
  handoff: VoiceHandoff;
  sourceDeviceLabel?: string;
  toolLabel?: string;
  onOpenChange?: (next: boolean) => void;
}) {
  const t = useT();
  const { transfer, secondsLeft, sourceLabel, targetLabel, muted, devices, pending, cancel, moveNow, error } = handoff;
  if (!transfer || transfer.terminalOutcome) return null;
  const live = transfer.mode === 'live';
  const waiting = transfer.phase === 'waiting';
  const device = devices.find((item) => item.logicalDeviceId === transfer.targetDeviceId)?.label;
  const source = sourceLabel ?? t('voice.ui.previousSession', 'the previous session');
  const target = targetLabel ?? t('voice.ui.destinationSession', 'the destination session');
  const from = sourceDeviceLabel
    ? t('voice.ui.sessionDevice', '{session} on {device}', { session: source, device: sourceDeviceLabel })
    : source;
  const to = device ? t('voice.ui.sessionDevice', '{session} on {device}', { session: target, device }) : target;
  const disabled = pending || secondsLeft <= 0;
  return (
    <Sheet defaultOpen onOpenChange={onOpenChange}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>
            {live ? t('voice.ui.movingLive', 'Moving Live') : t('voice.ui.movingDaily', 'Moving Daily Work')}
          </SheetTitle>
          <SheetDescription>
            {[t('voice.ui.routeSummary', '{from} to {to}', { from, to }), muted && t('voice.ui.muted', 'Muted')]
              .filter(Boolean)
              .join(' · ')}
          </SheetDescription>
        </SheetHeader>
        <SheetBody style={styles.transferBody}>
          <View style={styles.receiptHeader}>
            <Text style={styles.transferTitle}>
              {live
                ? t('voice.ui.requestsHeld', '{count} of 16 requests held', { count: transfer.heldCount })
                : waiting
                  ? t('voice.ui.waitingForTool', 'Waiting for current tool')
                  : t('voice.ui.preparingMove', 'Preparing move')}
            </Text>
            <Text style={styles.receiptDetail}>
              {live
                ? [
                    transfer.heldBytes !== undefined &&
                      t('voice.ui.bufferUsed', '{size} of 64 KiB used.', {
                        size: Math.ceil(transfer.heldBytes / 1024),
                      }),
                    t('voice.ui.heldFollow', 'Held requests follow Live when the move finishes.'),
                  ]
                    .filter(Boolean)
                    .join(' ')
                : toolLabel && waiting
                  ? t('voice.ui.toolRunning', '{tool} are running in {source}. Moving now won’t stop them.', {
                      tool: toolLabel,
                      source,
                    })
                  : t('voice.ui.toolContinues', 'Moving Voice won’t stop work in {source}.', { source })}
            </Text>
          </View>
          <Text style={styles.receiptDetail}>
            {live
              ? t(
                  'voice.ui.liveRollback',
                  '{seconds} seconds left. If Live can’t safely return to {source}, it will stop.',
                  { seconds: secondsLeft, source },
                )
              : t(
                  'voice.ui.dailyRollback',
                  'If the move doesn’t finish in {seconds} seconds, Voice stays in {source}.',
                  { seconds: secondsLeft, source },
                )}
          </Text>
          {error ? (
            <Text accessibilityRole="alert" style={styles.preflightAlert}>
              {t('voice.ui.voiceControlRequestFailed', 'Voice control request failed.')}
            </Text>
          ) : null}
          {!live && waiting && moveNow ? (
            <Button variant="primary" size="card" disabled={disabled} onPress={moveNow}>
              {t('voice.ui.moveNow', 'Move now')}
            </Button>
          ) : null}
          {cancel ? (
            <Button variant="outline" size="card" disabled={disabled} onPress={cancel}>
              {t('voice.ui.cancelMove', 'Cancel move')}
            </Button>
          ) : null}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** Autonomous voice for this session, from the composer: the wave and the two sheets it opens. */
function VoiceComposerWave(props: WebPluginSlotProps) {
  const t = useT();
  const { sessionId, statuses, nativeAudio, nativeRealtime, openSettings, holdVoiceSession, runNativeVoice } = props;
  const subscribe = useCallback((listener: () => void) => {
    const subscription = nativeVoice.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  const subscribeCaption = useCallback((listener: () => void) => {
    const subscription = nativeVoiceLiveCaption.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  const local = useSyncExternalStore(subscribe, () => nativeVoice.select(nativeVoice.store.state, sessionId));
  const captionState = useSyncExternalStore(subscribeCaption, () => nativeVoiceLiveCaption.store.state);
  const raw = statuses['po-voice'];
  const parsed = voiceActivityView(raw, t);
  // This phone's open Live peer is tracked under the session that started it; the bound session's status may lag it.
  const handoff = useVoiceHandoff(sessionId);
  const transfer = handoff.transfer;
  const moving =
    transfer &&
    !transfer.terminalOutcome &&
    (transfer.sourceSessionId === sessionId || transfer.targetSessionId === sessionId)
      ? transfer
      : undefined;
  const [dismissed, setDismissed] = useState<string>();
  const liveHere = local.live === 'connecting' || local.live === 'connected';
  const view = liveHere && parsed.mode !== 'auto' ? voiceActivityView('voice live:', t) : parsed;
  const on = view.mode === 'auto' || view.mode === 'live';
  const starting = local.mode === 'auto' && local.pending && !local.active;
  const [sheet, setSheet] = useState<'start' | 'end'>();
  const [signIn, setSignIn] = useState(false);
  const [capture, setCapture] = useState<boolean>();
  // Voice turning on or off settles whichever sheet was open; a failed start never flips it, so its sheet keeps the reason.
  const [wasOn, setWasOn] = useState(on);
  if (moving && sheet) setSheet(undefined);
  if (wasOn !== on) {
    setWasOn(on);
    setSheet(undefined);
    setSignIn(false);
  }

  // Re-read on every status line, so the mic ask clears once any device starts capturing.
  useEffect(() => {
    if (!sessionId || !on) return;
    let current = true;
    readNativeVoiceStatus(sessionId).then(
      (status) => {
        if (current) setCapture(status.media.capture);
      },
      // Unreadable status keeps the last known answer; the sheet still offers every control.
      (error: unknown) => {
        warnVoiceFrontend(
          'Native voice capture status read failed:',
          error instanceof Error ? error.name : typeof error,
        );
      },
    );
    return () => {
      current = false;
    };
  }, [sessionId, raw, on]);

  if (!sessionId || (!moving && !on && !starting && nativeAudio === undefined)) return null;

  const host = { holdVoiceSession, runNativeVoice, nativeAudio };
  const mode: NativeVoiceMode = view.mode === 'live' ? 'live' : 'legacy';
  // Live hears through its WebRTC peer, never server capture, so it never needs the ask.
  const micOff = mode !== 'live' && on && capture === false && !starting && nativeAudio !== undefined;
  const livePresentation =
    mode === 'live'
      ? deriveLiveVoicePresentation({
          viewedSessionId: sessionId,
          routeOwnerSessionId: liveHere ? sessionId : (handoff.sourceSessionId ?? null),
          routeReportsLive: view.mode === 'live',
          browserState: liveHere
            ? {
                sessionId,
                phase: local.live === 'connected' ? 'connected' : 'connecting',
                ...(local.realtime ? { realtime: local.realtime } : {}),
              }
            : undefined,
          transferring: Boolean(moving),
          captionState,
        })
      : undefined;
  // Live mutes this phone's realtime peer, which the status line does not report; trust the peer when it has spoken.
  const muted = mode === 'live' && local.muted !== undefined ? local.muted : view.microphoneMuted;
  const wave: WaveState =
    starting || view.phase === 'starting' || livePresentation?.media === 'connecting' || local.live === 'connecting'
      ? 'connecting'
      : on
        ? muted
          ? 'muted'
          : 'on'
        : 'off';
  const status = micOff
    ? t('voice.ui.noMicrophone', 'No microphone')
    : livePresentation?.media === 'connecting'
      ? t('voice.ui.connectingLive', 'Connecting Live')
      : livePresentation?.media === 'failed'
        ? t('voice.ui.liveDisconnected', 'Live disconnected')
        : livePresentation?.speech === 'speaking'
          ? t('voice.ui.speaking', 'Speaking')
          : livePresentation?.speech === 'interrupted'
            ? t('voice.ui.interruptedTitle', 'Interrupted')
            : muted
              ? t('voice.ui.muted', 'Muted')
              : sentence(view.label);
  const tone: DotTone =
    livePresentation?.media === 'failed'
      ? 'red'
      : livePresentation?.media === 'connecting' || livePresentation?.speech === 'interrupted'
        ? 'yellow'
        : livePresentation?.delegation === 'awaiting-approval'
          ? 'magenta'
          : livePresentation?.speech === 'speaking'
            ? 'cyan'
            : on && !micOff && !muted
              ? 'green'
              : 'neutral';

  const close = () => {
    setSheet(undefined);
    setSignIn(false);
    if (!on) dismissNativeVoiceResult(sessionId);
  };
  const start = (voiceMode?: NativeVoiceMode, allowUnknown = false) => {
    if (nativeAudio)
      void startNativeVoice(
        sessionId,
        nativeAudio,
        'auto',
        nativeRealtime,
        voiceMode,
        host,
        undefined,
        undefined,
        allowUnknown,
      );
  };
  const openSignIn = () => {
    close();
    openSettings?.('providers', { anchor: 'openai-codex' });
  };

  const liveStatus = local.liveStatus;
  const showSignIn = signIn || liveStatus?.kind === 'signed-out';
  const preflight =
    liveStatus?.kind === 'checking' ? (
      <Text style={styles.preflightChecking}>{t('voice.ui.checkingLiveSignIn', 'Checking Live sign-in…')}</Text>
    ) : liveStatus?.kind === 'unknown' || liveStatus?.kind === 'failed' || liveStatus?.kind === 'unsupported' ? (
      <View style={styles.preflightBox}>
        <Text accessibilityRole="alert" style={styles.preflightAlert}>
          {liveStatus.kind === 'unsupported'
            ? t('voice.ui.liveStatusUnsupported', 'This computer does not support Live status checks.')
            : liveStatus.kind === 'failed'
              ? t('voice.ui.liveStatusFailed', 'Live status check failed.')
              : t('voice.ui.liveStatusUnknown', 'Po could not confirm Live sign-in.')}
        </Text>
        <View style={styles.preflightActions}>
          <Button variant="outline" size="card" onPress={() => void refreshNativeLiveStatus(sessionId)}>
            {t('voice.ui.retryLiveStatus', 'Try again')}
          </Button>
          {liveStatus.kind === 'unknown' && liveStatus.unknownCount >= 2 ? (
            <Button
              variant="outline"
              size="card"
              onPress={() => {
                if (on) void switchNativeVoice(sessionId, 'live', nativeRealtime, host, true);
                else start('live', true);
              }}
            >
              {t('voice.ui.startLiveAnyway', 'Try starting Live anyway')}
            </Button>
          ) : null}
        </View>
      </View>
    ) : null;

  if (moving)
    return (
      <>
        <VoiceWaveView state={wave} moving onPress={() => setDismissed(undefined)} />
        {dismissed !== moving.transferId ? (
          <VoiceTransferSheet
            key={moving.transferId}
            handoff={handoff}
            onOpenChange={(next) => {
              if (!next) setDismissed(moving.transferId);
            }}
          />
        ) : null}
      </>
    );
  return (
    <>
      <VoiceWaveView
        state={wave}
        onPress={() => {
          if (!on) setSheet('start');
          else void controlNativeVoice(sessionId, muted ? 'unmute' : 'mute');
        }}
        onLongPress={() => setSheet('end')}
      />
      <VoiceStartSheet
        preflight={preflight}
        ownership={<VoiceOwnershipContent {...props} handoff={handoff} />}
        open={sheet === 'start' && !on}
        onOpenChange={(next) => (next ? setSheet('start') : close())}
        signIn={showSignIn}
        failure={local.error}
        onSignIn={openSignIn}
        onPick={(voiceMode) => {
          setSignIn(false);
          start(voiceMode);
        }}
      />
      <VoiceEndSheet
        preflight={preflight}
        ownership={<VoiceOwnershipContent {...props} handoff={handoff} />}
        state={{
          mode,
          modeDisabled: local.pending,
          status,
          tone,
          caption: livePresentation?.ownership === 'this-session' ? livePresentation.caption : undefined,
          micOff,
          signIn: showSignIn,
          failure: local.error,
        }}
        open={sheet === 'end' && on}
        onOpenChange={(next) => (next ? setSheet('end') : close())}
        onSignIn={openSignIn}
        onUseMic={() => start()}
        onModeChange={(next) => {
          setSignIn(false);
          void switchNativeVoice(sessionId, next, nativeRealtime, host).then((result) => {
            if (result === 'sign-in') setSignIn(true);
          });
        }}
        onEnd={() => {
          close();
          void endNativeVoice(sessionId);
        }}
      />
    </>
  );
}

const RECEIPTS = {
  waiting_for_tool: { title: 'Waiting for current tool', detail: 'Po will use your message when the tool finishes.' },
  queued: { title: 'Queued', detail: 'Saved for the next turn, after this response.' },
  transfer: { title: 'Held for transfer', detail: 'Your message is on hold until the voice session moves.' },
  approval: { title: 'Waiting for approval', detail: 'Review the pending request before Po can continue.' },
} satisfies Record<VoiceReceiptKind, { title: string; detail: string }>;

export function VoiceReceiptView({ kind }: { kind: VoiceReceiptKind }) {
  const { title, detail } = RECEIPTS[kind];
  return (
    <View style={styles.receiptHeader} accessibilityLiveRegion="polite">
      <Text style={[styles.receipt, kind === 'approval' && styles.receiptAsk]}>{title}</Text>
      <Text style={styles.receiptDetail}>{detail}</Text>
    </View>
  );
}

// The actions slot sits beside Send. Keep the receipt above the dock without remounting the input.
export function VoiceComposerRegion({ sessionId, children }: WebPluginSlotProps) {
  const kind = useVoiceReceipt(sessionId);
  return (
    <>
      {kind ? (
        <View style={styles.receiptDock}>
          <VoiceReceiptView kind={kind} />
        </View>
      ) : null}
      {children}
    </>
  );
}

/** The composer's voice actions: the wave for autonomous voice, then dictation. */
export function VoiceComposerActions(props: WebPluginSlotProps) {
  return (
    <>
      <VoiceComposerWave {...props} />
      <VoiceComposerMic {...props} />
    </>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'base' | 'lg', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    transferBody: { gap: theme.spacing(4), padding: theme.spacing(4) },
    transferTitle: {
      ...text('lg', theme.colors.hi),
      fontSize: theme.fontSize.xl,
      fontWeight: theme.fontWeight.semibold,
    },
    receiptDock: { paddingHorizontal: theme.spacing(4), paddingBottom: theme.spacing(2) },
    receiptHeader: { gap: theme.spacing(1), paddingHorizontal: theme.spacing(1) },
    receipt: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    receiptAsk: { color: theme.colors.magenta },
    receiptDetail: { ...text('base', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.base },
    pulse: { position: 'absolute', top: -2, right: -4 },
    body: { gap: theme.spacing(3) },
    statusRow: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(3) },
    statusText: { flex: 1, gap: 2 },
    statusTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    caption: {
      ...text('base', theme.colors.text),
      paddingLeft: theme.spacing(2.5),
      borderLeftWidth: 2,
      borderLeftColor: theme.colors.cyan,
    },
    ask: {
      gap: theme.spacing(2),
      padding: theme.spacing(3),
      borderRadius: theme.borderRadius.md,
      backgroundColor: theme.colors['tint-magenta'],
      alignItems: 'flex-start',
    },
    askText: text('base', theme.colors.text),
    preflightChecking: text('base', theme.colors.dim),
    preflightBox: {
      gap: theme.spacing(2),
      padding: theme.spacing(3),
      borderRadius: theme.borderRadius.md,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.panel,
      alignItems: 'flex-start',
    },
    preflightAlert: text('base', theme.colors.yellow),
    preflightActions: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
    failure: text('base', theme.colors.red),
  };
});
