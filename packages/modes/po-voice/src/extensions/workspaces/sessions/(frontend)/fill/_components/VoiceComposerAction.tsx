import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  AudioLinesIcon,
  Button,
  CloseIcon,
  LoaderIcon,
  MicIcon,
  Popover,
  PopoverAnchor,
  PopoverClose,
  PopoverContent,
  StopIcon,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { type ReactNode, useEffect, useState } from 'react';

import { activeVoiceSession, voiceMediaBrowserState } from '../../_lib/voiceMediaWakeStore';
import { ManualComposerRecorder, type ManualComposerRecorderState } from '../_lib/manualComposerRecorder';
import { voiceActivityView } from '../_lib/voiceActivityView';

const MANUAL_UNAVAILABLE_LABEL = 'manual voice is unavailable while autonomous voice is active';

/**
 * The recorder's last failure, floated above the mic instead of inline: inline
 * text widened the action row and pushed Send onto its own line on phones.
 */
export function VoiceComposerError({
  error,
  onDismiss,
  children,
}: {
  error: string | undefined;
  onDismiss: () => void;
  children: ReactNode;
}) {
  const t = useT();
  return (
    <Popover
      open={error !== undefined}
      onOpenChange={(open) => {
        if (!open) onDismiss();
      }}
    >
      <PopoverAnchor asChild>{children}</PopoverAnchor>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        collisionPadding={12}
        role="alert"
        data-testid="composer-voice-error"
        // The composer keeps focus so the person can keep typing.
        onOpenAutoFocus={(event) => event.preventDefault()}
        className="w-64 flex-row items-start gap-2 border-po-edge-red bg-po-tint-red p-2.5 text-sm leading-relaxed text-po-red"
      >
        <AlertIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0 flex-1 break-words">{error}</span>
        <PopoverClose
          aria-label={t('voice.ui.dismiss', 'dismiss')}
          className="shrink-0 rounded-sm p-0.5 hover:bg-po-tint-red"
        >
          <CloseIcon aria-hidden className="size-3.5" />
        </PopoverClose>
      </PopoverContent>
    </Popover>
  );
}
function RecordingElapsed() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const start = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <span role="timer" className="text-sm tabular-nums">
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
    </span>
  );
}

/** Voice control in the composer action slot on desktop and mobile. */
export function VoiceComposerAction({
  sessionId,
  appendComposerDraft,
  statuses,
  registeredModes,
  activeModes,
  externalVoiceControls,
}: WebPluginSlotProps) {
  const t = useT();
  const ownedSession = useStore(activeVoiceSession.store, (state) => state);
  const browserMedia = useStore(voiceMediaBrowserState.store);
  const view = voiceActivityView(statuses['po-voice'], t);
  // The recorder publishes into state rather than being read during render, so the
  // button re-renders from the phase it last announced.
  const [manualState, setManualState] = useState<ManualComposerRecorderState>({
    phase: 'idle',
  });
  const [manualRecorder] = useState(() => {
    const recorder: ManualComposerRecorder = new ManualComposerRecorder(appendComposerDraft, () => {
      setManualState(recorder.snapshot());
    });
    return recorder;
  });
  const manualPhase = manualState.phase;
  const manualError = manualState.error;
  const globalLive =
    browserMedia?.sessionId === null &&
    browserMedia.realtime !== undefined &&
    browserMedia.realtime.connection !== 'closed';
  const enabled = activeModes?.includes('voice') === true;
  const autonomous = enabled || view.mode === 'auto' || view.mode === 'live' || ownedSession !== null || globalLive;

  const localAuto =
    view.mode === 'auto' &&
    sessionId !== null &&
    (ownedSession === null || ownedSession === sessionId) &&
    (!browserMedia ||
      (browserMedia.sessionId === sessionId &&
        browserMedia.phase === 'connected' &&
        !browserMedia.ownership &&
        !browserMedia.realtime));
  const localLive =
    view.mode === 'live' &&
    sessionId !== null &&
    (ownedSession === null || ownedSession === sessionId) &&
    browserMedia?.realtime !== undefined &&
    (browserMedia.sessionId === null || browserMedia.sessionId === sessionId) &&
    !browserMedia.ownership &&
    browserMedia.realtime.connection === 'connected';
  const liveMuted = localLive && browserMedia.realtime?.muted === true;
  const liveListening =
    localLive && !liveMuted && (browserMedia.realtime?.listening === true || browserMedia.realtime?.speaking === true);
  const remoteLive = globalLive && !localLive && view.mode !== 'live';
  const muted = (localAuto && view.microphoneMuted) || liveMuted;
  const listening =
    (localAuto && !muted && /\b(listening|hearing speech)\b/u.test(statuses['po-voice'] ?? '')) || liveListening;
  const wave = muted || listening;

  useEffect(() => () => manualRecorder.dispose(), [manualRecorder]);

  useEffect(() => {
    manualRecorder.setAppend(appendComposerDraft);
  }, [appendComposerDraft, manualRecorder]);

  useEffect(() => {
    manualRecorder.reset();
  }, [sessionId, autonomous, manualRecorder]);

  const act = (): void => {
    if (!autonomous) void manualRecorder.toggle(sessionId);
  };

  const recording = !autonomous && manualPhase === 'recording';
  const label = muted
    ? t('voice.ui.microphoneMuted', 'microphone muted')
    : listening
      ? t('voice.ui.listening', 'listening')
      : remoteLive
        ? t('voice.ui.liveIsTalkingInAnotherSession', 'live is talking in another session')
        : autonomous
          ? MANUAL_UNAVAILABLE_LABEL
          : (manualError ??
            (recording
              ? t('voice.ui.stopVoiceRecordingAndFillThePrompt', 'stop voice recording and fill the prompt')
              : manualPhase === 'transcribing'
                ? t('voice.ui.transcribingVoiceRecording', 'transcribing voice recording')
                : manualPhase === 'starting'
                  ? t('voice.ui.startingVoiceRecording', 'starting voice recording')
                  : t('voice.ui.startVoiceRecording', 'start voice recording')));
  const phase = autonomous ? 'blocked' : manualPhase;
  const tone = manualError && !autonomous ? 'text-po-red' : 'text-po-dim';

  if (!registeredModes?.includes('voice-auto') || (externalVoiceControls && autonomous)) return null;

  return (
    <>
      <VoiceComposerError error={autonomous ? undefined : manualError} onDismiss={() => manualRecorder.reset()}>
        <Button
          type="button"
          variant={recording ? 'danger-outline' : 'ghost'}
          size={wave || remoteLive ? 'sm' : 'icon-md'}
          data-testid="composer-voice-action"
          data-voice-mode={
            localLive ? 'live' : remoteLive ? 'remote' : autonomous ? 'auto' : recording ? 'manual' : 'off'
          }
          data-voice-phase={phase}
          aria-label={label}
          title={label}
          disabled={sessionId === null || autonomous || manualPhase === 'starting' || manualPhase === 'transcribing'}
          onClick={act}
          className={
            wave
              ? muted
                ? 'h-7 rounded-full border border-po-border px-2 text-po-dim disabled:opacity-100'
                : 'h-7 rounded-full border border-transparent bg-po-green/10 px-2 text-po-green disabled:opacity-100'
              : remoteLive
                ? 'h-7 shrink-0 gap-1.5 rounded-full border border-po-border-soft bg-po-bg px-2 text-xs text-po-dim disabled:opacity-100'
                : `shrink-0 ${tone}`
          }
        >
          {wave ? (
            <span aria-hidden data-voice-wave={muted ? 'muted' : 'listening'} className="flex items-center gap-2">
              {muted ? (
                <span className="relative size-4">
                  <AudioLinesIcon className="size-4" />
                  <span className="absolute inset-x-0 top-1/2 h-px -rotate-45 bg-current" />
                </span>
              ) : (
                <span className="size-2.5 rounded-full bg-current" />
              )}
              <span className="flex items-center gap-0.5">
                {[6, 12, 8, 5, 10, 16, 11, 6, 8, 5, 9, 6].map((height, index) => (
                  <span
                    key={index}
                    className={
                      muted
                        ? 'w-0.5 rounded-full bg-current'
                        : 'w-0.5 rounded-full bg-current motion-safe:animate-pulse'
                    }
                    style={{
                      height: muted ? 9 : height,
                      animationDelay: muted ? undefined : index * -110 + 'ms',
                    }}
                  />
                ))}
              </span>
            </span>
          ) : remoteLive ? (
            <>
              <AudioLinesIcon aria-hidden className="size-3.5 text-po-dim" />
              <span className="truncate">{t('voice.composer.elsewhere', 'Live elsewhere')}</span>
            </>
          ) : recording ? (
            <StopIcon className="size-3 fill-current" />
          ) : manualPhase === 'starting' || manualPhase === 'transcribing' ? (
            <LoaderIcon className="size-4 animate-spin" />
          ) : manualError && !autonomous ? (
            <AlertIcon className="size-4" />
          ) : enabled ? (
            <AudioLinesIcon className="size-4" />
          ) : (
            <MicIcon className="size-4" />
          )}
        </Button>
      </VoiceComposerError>
      {recording && <RecordingElapsed />}
      <output className="sr-only">{!autonomous && manualPhase !== 'idle' ? label : null}</output>
      {!autonomous && manualPhase !== 'idle' && (
        <Button
          type="button"
          variant="ghost"
          size="icon-md"
          className="size-11 shrink-0"
          aria-label={t('voice.ui.discardRecording', 'Discard recording')}
          title={t('voice.ui.discardRecording', 'Discard recording')}
          onClick={() => manualRecorder.reset()}
        >
          <CloseIcon aria-hidden className="size-4" />
        </Button>
      )}
    </>
  );
}
