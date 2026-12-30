import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { AlertIcon, AudioLinesIcon, Button, MicIcon, PlusIcon, SendIcon, StopIcon } from '@agimon-ai/po-web-components';
/*
 * Plain CSF objects: the style-system renderer parses this file statically and
 * mounts the exported `render`, so no Storybook runtime is imported and the
 * default export is a bare `const meta`.
 *
 * Only the states the props reach are here. Recording, starting and
 * transcribing come from the button's own recorder, which opens the microphone
 * through getUserMedia; the headless renderer has no device to grant, so
 * driving it would be faking the one thing the button reports.
 */
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import type { CSSProperties } from 'react';

import { voiceMediaBrowserState } from '../../_lib/voiceMediaWakeStore';
import { VoiceComposerAction, VoiceComposerError } from './VoiceComposerAction';

const slot = (status?: string, sessionId: string | null = 's1') => ({
  ...slotPropsFixture({ sessionId, statuses: status === undefined ? {} : { 'po-voice': status } }).props,
  registeredModes: ['voice-auto'],
});

const meta = {
  title: 'Voice/VoiceComposerAction',
  component: VoiceComposerAction,
  tags: ['style-system', 'mockup'],
};

export default meta;

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      {(['Listening', 'Muted', 'Voice off'] as const).map((state) => (
        <div key={state} className="flex flex-col gap-2">
          <span className="text-sm text-po-text">{state}</span>
          <div className="flex items-center justify-end gap-3 rounded-xl border border-po-border bg-po-panel p-2">
            <PlusIcon aria-hidden className="size-4 text-po-dim" />
            <VoiceComposerAction
              {...slot(
                state === 'Listening'
                  ? 'voice auto: listening'
                  : state === 'Muted'
                    ? 'voice auto: microphone muted'
                    : undefined,
              )}
            />
            <Button variant="primary" size="lg">
              Send
            </Button>
          </div>
        </div>
      ))}
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">no session · disabled</span>
        <div className="flex items-center gap-2">
          <VoiceComposerAction {...slot(undefined, null)} />
        </div>
      </div>
    </div>
  ),
};

/** A server without Voice leaves the composer's other actions untouched. */
export const VoiceUnavailable = {
  render: () => (
    <div className="flex items-center gap-2 bg-po-bg p-6">
      <VoiceComposerAction {...slot()} registeredModes={[]} />
      <Button variant="primary" size="lg">
        Send
      </Button>
    </div>
  ),
};

/** A failed transcription on a phone-width composer row: the notice floats, Send stays on the row. */
export const TranscriptionError = {
  render: () => (
    <div className="flex h-56 w-[393px] flex-col justify-end bg-po-bg p-3">
      <div className="flex items-center gap-1 rounded-md border border-po-border bg-po-panel p-2">
        <Button variant="ghost" size="icon-md" aria-label="Add to this message" className="shrink-0 text-po-dim">
          <PlusIcon className="size-4" />
        </Button>
        <span className="min-w-0 flex-1" />
        <VoiceComposerError error="Voice transcription is not configured." onDismiss={() => undefined}>
          <Button
            variant="ghost"
            size="icon-md"
            aria-label="Voice transcription is not configured."
            className="shrink-0 text-po-red"
          >
            <AlertIcon className="size-4" />
          </Button>
        </VoiceComposerError>
        <Button variant="outline" size="lg">
          Queue
        </Button>
        <Button variant="primary" size="lg" className="gap-2 px-3">
          <SendIcon aria-hidden className="size-4" />
          Send
        </Button>
      </div>
    </div>
  ),
};

const WAVE_BARS = [6, 12, 8, 5, 10, 16, 11, 6, 8, 5, 9, 6] as const;

type ComposerTargetState =
  | 'live-listening'
  | 'live-speaking'
  | 'live-muted'
  | 'live-remote'
  | 'daily-listening'
  | 'manual-idle'
  | 'manual-recording';

const COMPOSER_TARGETS: ReadonlyArray<{ id: ComposerTargetState; label: string; ariaLabel: string; note: string }> = [
  {
    id: 'live-listening',
    label: 'Local Live · listening',
    ariaLabel: 'Live listening',
    note: 'Active local Live owner',
  },
  {
    id: 'live-speaking',
    label: 'Local Live · speaking',
    ariaLabel: 'Live speaking',
    note: 'Assistant speaking in Live',
  },
  { id: 'live-muted', label: 'Local Live · muted', ariaLabel: 'Live microphone muted', note: 'Local Live muted' },
  {
    id: 'live-remote',
    label: 'Remote-owned Live',
    ariaLabel: 'Live is active in Planning',
    note: 'Dictation disabled while Planning holds Live',
  },
  {
    id: 'daily-listening',
    label: 'Daily Work · listening',
    ariaLabel: 'Daily Work listening',
    note: 'Active Daily Work owner',
  },
  {
    id: 'manual-idle',
    label: 'Manual dictation · idle',
    ariaLabel: 'Start voice recording',
    note: 'Available when autonomous voice is off',
  },
  {
    id: 'manual-recording',
    label: 'Manual dictation · recording',
    ariaLabel: 'Stop voice recording and fill the prompt',
    note: 'Press stop to transcribe into draft',
  },
];

function ComposerPill({ state, ariaLabel }: { state: ComposerTargetState; ariaLabel: string }) {
  const isWave =
    state === 'live-listening' || state === 'live-speaking' || state === 'live-muted' || state === 'daily-listening';
  const isMuted = state === 'live-muted';
  const isRemote = state === 'live-remote';
  const isRecording = state === 'manual-recording';

  if (isWave) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-label={ariaLabel}
        title={ariaLabel}
        className={`h-7 shrink-0 rounded-full border px-2 ${isMuted ? 'border-po-border text-po-dim' : 'border-transparent bg-po-green/10 text-po-green'}`}
      >
        <span aria-hidden className="flex items-center gap-2">
          {isMuted ? (
            <span className="relative size-4">
              <AudioLinesIcon className="size-4" />
              <span className="absolute inset-x-0 top-1/2 h-px -rotate-45 bg-current" />
            </span>
          ) : (
            <span className="size-2 rounded-full bg-current" />
          )}
          <span className="flex items-center gap-0.5">
            {WAVE_BARS.map((height, index) => (
              <span
                key={index}
                className={`w-0.5 rounded-full bg-current ${isMuted ? '' : 'motion-safe:animate-pulse'}`}
                style={{ height: isMuted ? 8 : height }}
              />
            ))}
          </span>
        </span>
      </Button>
    );
  }

  if (isRemote) {
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled
        aria-label={ariaLabel}
        title={ariaLabel}
        className="h-7 shrink-0 gap-1.5 rounded-full border border-po-border-soft bg-po-bg px-2 text-xs text-po-dim disabled:opacity-100"
      >
        <AudioLinesIcon aria-hidden className="size-3.5 text-po-dim" />
        <span className="truncate">In Planning</span>
      </Button>
    );
  }

  return (
    <span className="flex shrink-0 items-center gap-1.5">
      <Button
        type="button"
        variant={isRecording ? 'danger-outline' : 'ghost'}
        size="icon-md"
        aria-label={ariaLabel}
        title={ariaLabel}
        className={isRecording ? 'shrink-0' : 'shrink-0 text-po-dim'}
      >
        {isRecording ? <StopIcon className="size-3 fill-current" /> : <MicIcon className="size-4" />}
      </Button>
      {isRecording ? <span className="text-xs tabular-nums text-po-red">0:14</span> : null}
    </span>
  );
}

function LiveComposerMatrix({ dark = false }: { dark?: boolean }) {
  return (
    <div
      style={themeCssVariables(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!) as CSSProperties}
      data-theme={dark ? 'po-nord-dark' : 'po-one-light'}
      className="flex w-full max-w-md flex-col gap-4 bg-po-bg p-4 font-sans text-po-text"
    >
      {COMPOSER_TARGETS.map((item) => (
        <div key={item.id} className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-xs font-medium text-po-hi">{item.label}</span>
            <span className="text-2xs text-po-dim">{item.note}</span>
          </div>
          <div className="flex items-center gap-2 rounded-xl border border-po-border bg-po-panel p-2">
            <Button variant="ghost" size="icon-md" aria-label="Add to this message" className="shrink-0 text-po-dim">
              <PlusIcon className="size-4" />
            </Button>
            <span className="min-w-0 flex-1 truncate text-xs text-po-dim">Ask Po anything...</span>
            <ComposerPill state={item.id} ariaLabel={item.ariaLabel} />
            <Button variant="primary" size="md" className="shrink-0 gap-1.5 px-3">
              <SendIcon aria-hidden className="size-3.5" />
              Send
            </Button>
          </div>
        </div>
      ))}
    </div>
  );
}

/** Target: composer voice control states across local Live, muted, remote-owned, Daily Work, and manual dictation. */
export const LiveComposerStates = { render: () => <LiveComposerMatrix /> };
export const LiveComposerStatesDark = { render: () => <LiveComposerMatrix dark /> };

function ComposerProductionFrame({
  label,
  mode,
  realtime,
  sessionId = 's1',
}: {
  label: string;
  mode: string;
  realtime?: {
    connection: 'connecting' | 'connected' | 'closed' | 'failed';
    listening: boolean;
    speaking: boolean;
    muted: boolean;
  };
  sessionId?: string | null;
}) {
  voiceMediaBrowserState.update(() => (realtime ? { sessionId, phase: 'connected', realtime } : undefined));
  return (
    <div className="flex w-full max-w-md flex-col gap-2 bg-po-bg p-4">
      <div className="flex items-center justify-between gap-4 rounded-xl border border-po-border bg-po-panel px-3 py-2">
        <span className="text-xs font-medium text-po-hi">{label}</span>
        <VoiceComposerAction {...slot(mode, 's1')} />
      </div>
    </div>
  );
}

/** Production VoiceComposerAction: active local Live listening waveform. */
export const LocalLiveListening = {
  render: () => (
    <ComposerProductionFrame
      label="Local Live · listening"
      mode="voice live: on"
      realtime={{ connection: 'connected', listening: true, speaking: false, muted: false }}
    />
  ),
};

/** Production VoiceComposerAction: active local Live muted waveform. */
export const LocalLiveMuted = {
  render: () => (
    <ComposerProductionFrame
      label="Local Live · muted"
      mode="voice live: on"
      realtime={{ connection: 'connected', listening: false, speaking: false, muted: true }}
    />
  ),
};

/** Production VoiceComposerAction: remote Live owned by another session. */
export const RemoteLiveElsewhere = {
  render: () => (
    <ComposerProductionFrame
      label="Remote Live · elsewhere"
      mode=""
      sessionId={null}
      realtime={{ connection: 'connected', listening: true, speaking: false, muted: false }}
    />
  ),
};
