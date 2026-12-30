import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  AudioLinesIcon,
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  StatusDisclosure,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useState } from 'react';

import { replySession } from '../../_lib/voiceMediaWakeStore';
import { OutbackHandoff } from './OutbackHandoff';
import { SpokenRepliesMenuItem } from './SpokenRepliesMenuItem';
import {
  faceOf,
  VoiceActivityCard,
  VoicePreflight,
  type VoiceActivityCardProps,
  type VoiceMode,
} from './VoiceActivityCard';
import { receiptCopy } from './VoiceReceipt';

type RequestedMode = NonNullable<WebPluginSlotProps['outbackVoiceMode']>;

export function voiceSessionConnected(slot: WebPluginSlotProps) {
  const { sessionId } = slot;
  if (!sessionId) return false;
  const status = slot.resolveSessionLiveStatus ? slot.resolveSessionLiveStatus(sessionId) : slot.ownerLiveStatus;
  return (
    slot.canInteract === true &&
    status?.authorization === 'interactive' &&
    status.connection === 'connected' &&
    status.freshness === 'live'
  );
}

export function VoiceConfirmation({
  mode,
  destination,
  pending,
  canStart,
  onStart,
  onCancel,
}: {
  mode: RequestedMode;
  destination: string;
  pending?: boolean;
  canStart: boolean;
  onStart: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  return (
    <>
      <strong className="break-words text-po-hi">
        {mode === 'daily'
          ? t('voice.outback.dailyDestination', 'Daily Work with {destination}', { destination })
          : t('voice.outback.liveDestination', 'Live with {destination}', { destination })}
      </strong>
      <p>
        {mode === 'daily'
          ? t(
              'voice.outback.dailyConsent',
              'Your microphone stays on. After each pause, your words are sent automatically to this conversation.',
            )
          : t(
              'voice.outback.liveConsent',
              'Use your microphone to talk in real time. You can interrupt Po as you speak.',
            )}
      </p>
      <div className="flex gap-2">
        <Button variant="ghost" disabled={pending} onClick={onCancel}>
          {t('voice.outback.cancel', 'Cancel')}
        </Button>
        <Button disabled={!canStart} onClick={onStart}>
          {mode === 'daily'
            ? t('voice.outback.startDaily', 'Start Daily Work')
            : t('voice.outback.startLive', 'Start Live')}
        </Button>
      </div>
    </>
  );
}

export function OutbackVoiceControls({
  slot,
  card,
  canUseLive,
  signInHint,
  start,
}: {
  slot: WebPluginSlotProps;
  card: VoiceActivityCardProps;
  canUseLive: boolean;
  signInHint: boolean;
  start: (mode: VoiceMode) => void;
}) {
  const t = useT();
  const { state, actions, pending, error, preflight } = card;
  const { sessionId, outbackVoiceMode } = slot;
  const idle = state.kind === 'idle' && !card.ownership;
  const [request, setRequest] = useState(outbackVoiceMode);
  const [moveOptions, setMoveOptions] = useState(false);
  const [open, setOpen] = useState(idle && !!request);
  const [mode, setMode] = useState(idle ? request : undefined);
  // A camp request is a one-time selection, not a persistent mode preference.
  if (request !== outbackVoiceMode) {
    setRequest(outbackVoiceMode);
    if (idle && outbackVoiceMode) {
      setMode(outbackVoiceMode);
      setOpen(true);
    }
  }
  if (!idle && mode) {
    setOpen(false);
    setMode(undefined);
  }
  const playing = useStore(replySession.store, (id) => id === sessionId);
  if (!sessionId) return null;
  const manual = state.kind === 'manual';
  const connected = voiceSessionConnected(slot);
  const destination = slot.outbackVoiceSessionName || sessionId;
  const face = faceOf(state);
  const muted =
    state.kind === 'daily' ? state.view.microphoneMuted : state.kind === 'live' && state.realtime?.muted === true;
  const label = t('voice.outback.voice', 'Hands-free voice');
  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setMode(undefined);
      setMoveOptions(false);
    }
  };
  const active = state.kind === 'daily' || state.kind === 'live';
  const receipt =
    connected && active && card.receipt && (!card.ownership || card.ownership.kind === 'deviceLive')
      ? receiptCopy(card.receipt)
      : undefined;
  const { handoff } = card;
  const elsewhere = state.kind === 'daily-elsewhere' || state.kind === 'live-elsewhere';
  const showHandoff =
    handoff &&
    (!card.ownership || card.ownership.kind === 'deviceLive') &&
    (handoff.transfer || (elsewhere && (handoff.muted || handoff.devices.length)));
  const canChooseMove = showHandoff && elsewhere && handoff.muted && !handoff.transfer && handoff.devices.length > 0;
  const controls = (
    <div className="flex items-center gap-1">
      <Popover open={open && !manual} onOpenChange={changeOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            className="size-12 rounded-full bg-linear-to-b from-[#ffe2a4] to-[#efad56] p-0 text-[#382032] hover:text-[#382032] sm:size-15"
            disabled={manual}
            aria-label={label}
            title={label}
            data-voice-phase={manual ? 'idle' : face.phase}
            data-outback-voice-muted={muted || undefined}
            data-outback-voice-active={active || state.kind === 'switching' || pending || undefined}
          >
            <AudioLinesIcon aria-hidden className="size-6" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          aria-label={label}
          side="top"
          align="center"
          className={
            showHandoff
              ? 'w-sm max-w-full max-h-96 overflow-y-auto gap-3 rounded-2xl p-0 text-sm text-po-hi'
              : 'w-80 gap-2 rounded-2xl p-3 text-sm text-po-text'
          }
        >
          {showHandoff ? (
            <OutbackHandoff
              handoff={{
                ...handoff,
                muted: handoff.muted && !moveOptions,
                pending: pending || handoff.pending || !connected,
              }}
              source={handoff.sourceLabel ?? handoff.sourceSessionId ?? t('voice.outback.other', 'another session')}
              destination={handoff.targetLabel ?? handoff.transfer?.targetSessionId ?? destination}
              deviceName={
                card.ownership?.deviceName ??
                handoff.devices.find((device) => device.logicalDeviceId === handoff.localDeviceId)?.label
              }
              moveDailyWorkHere={actions.moveDailyWorkHere}
              routeLiveHere={actions.routeLiveHere}
              sessionId={sessionId}
              sessions={handoff.muted ? slot.listSessions?.() : undefined}
              openSession={slot.openSession}
            />
          ) : idle ? (
            <>
              {mode ? (
                <VoiceConfirmation
                  pending={pending}
                  mode={mode}
                  destination={destination}
                  canStart={connected && !playing && !pending && (mode === 'daily' || canUseLive)}
                  onCancel={() => changeOpen(false)}
                  onStart={() => start(mode === 'daily' ? 'legacy' : 'live')}
                />
              ) : (
                <>
                  <div className="border-b border-po-border pb-2">
                    <p className="truncate text-xs text-po-dim">{destination}</p>
                    <strong>{label}</strong>
                  </div>
                  <Button variant="outline" onClick={() => setMode('daily')}>
                    {t('voice.outback.daily', 'Daily Work')}
                  </Button>
                  <Button variant="outline" disabled={!canUseLive} onClick={() => setMode('live')}>
                    {t('voice.ui.live', 'Live')}
                  </Button>
                </>
              )}
              {!connected ? (
                <p role="alert">{t('voice.outback.offline', 'Connect to this conversation to start voice.')}</p>
              ) : playing ? (
                <p>{t('voice.outback.stopReplies', 'Mute spoken replies before starting voice.')}</p>
              ) : mode === 'live' && !canUseLive ? (
                <p>{t('voice.outback.noLive', 'Live is unavailable for this conversation.')}</p>
              ) : null}
              {mode === 'live' && signInHint ? (
                <Button variant="outline" onClick={() => slot.openSettings?.('providers', { anchor: 'openai-codex' })}>
                  {t('voice.outback.signIn', 'Sign in to OpenAI Codex for Live')}
                </Button>
              ) : null}
              {connected && !playing && !mode && <SpokenRepliesMenuItem {...slot} outback />}
              {mode === 'live' && <VoicePreflight pending={pending} preflight={preflight} />}
            </>
          ) : (
            <VoiceActivityCard
              {...card}
              receipt={undefined}
              pending={pending || !connected}
              picker={undefined}
              actions={{ ...actions, useDailyWork: undefined }}
              error={null}
            />
          )}
        </PopoverContent>
      </Popover>
      {canChooseMove ? (
        <Button
          variant="outline"
          className="min-h-11 rounded-full bg-po-panel"
          disabled={!connected || pending}
          onClick={() => {
            setMoveOptions(true);
            setOpen(true);
          }}
        >
          {t('voice.outback.moveOptions', 'Move voice here')}
        </Button>
      ) : (
        !idle &&
        !manual && (
          <output className="rounded-full bg-po-panel px-2 py-1 text-sm text-po-hi">
            {state.kind === 'live' && face.detail ? face.detail : face.label}
          </output>
        )
      )}
      {idle && connected && playing && <SpokenRepliesMenuItem {...slot} outback />}
      {error && (
        <span role="alert" className="rounded-md bg-po-panel p-2 text-sm text-po-yellow">
          {error}
        </span>
      )}
    </div>
  );
  return (
    <div className="flex min-w-0 max-w-full flex-col items-center gap-2">
      {receipt && (
        <StatusDisclosure
          icon={<AudioLinesIcon aria-hidden className="size-6" />}
          label={t('voice.outback.details', 'Voice details')}
          context={state.kind === 'daily' ? t('voice.outback.daily', 'Daily Work') : t('voice.ui.live', 'Live')}
          status={receipt.title}
          detail={receipt.detail}
        />
      )}
      {controls}
    </div>
  );
}
