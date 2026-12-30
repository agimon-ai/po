import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects: the style-system renderer parses this file statically and
 * mounts the exported `render`, so no Storybook runtime is imported and the
 * default export is a bare `const meta`.
 *
 * The variants are the raw `po-voice` status lines the session publishes,
 * parsed by the component's own reader. The conflict row is the one state that
 * is not in a status: it comes from the page-wide media store, which is keyed
 * by session id, so only that variant's session sees it.
 */
import { AudioLinesIcon, Button, Dot, Kbd, Panel, RadioGroup, RadioGroupCard } from '@agimon-ai/po-web-components';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { useState, type CSSProperties } from 'react';

import type { VoiceReceiptKind } from '../../../../../../types/voiceReceipt';
import { voiceMediaBrowserState } from '../../_lib/voiceMediaWakeStore';
import { voiceActivityView } from '../_lib/voiceActivityView';
import { VoiceConfirmation } from './OutbackVoiceControls';
import { VoiceActivityCard } from './VoiceActivityCard';
import { VoiceActivitySection } from './VoiceActivitySection';

const CONFLICT_SESSION = 'voice-conflict';
voiceMediaBrowserState.update(() => ({ sessionId: CONFLICT_SESSION, phase: 'conflict' }));

const slot = (status?: string, sessionId: string | null = 's1') =>
  slotPropsFixture({ sessionId, statuses: status === undefined ? {} : { 'po-voice': status } }).props;

const meta = {
  title: 'Voice/VoiceActivitySection',
  component: VoiceActivitySection,
  tags: ['style-system', 'mockup'],
};

export default meta;

export const ControlOnlyRail = {
  render: () => (
    <div className="w-64 bg-po-bg p-2">
      <VoiceActivityCard
        state={{ kind: 'daily', view: voiceActivityView('voice auto: listening'), signInHint: false }}
        picker={{ value: 'legacy', disabled: false, onPick: () => undefined }}
        actions={{ mute: () => undefined, end: () => undefined }}
        pending={false}
        error={null}
      />
    </div>
  ),
};

export const EdgeDailyWork = {
  render: () => (
    <div className="bg-po-bg p-6">
      <VoiceActivityCard
        state={{ kind: 'daily', view: voiceActivityView('voice auto: listening'), signInHint: false }}
        actions={{ mute: () => undefined, end: () => undefined }}
        pending={false}
        error={null}
      />
    </div>
  ),
};

export const Playground = {
  render: () => (
    <div className="flex flex-col gap-6 bg-po-bg p-6">
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">idle</span>
        <VoiceActivitySection {...slot()} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">auto · listening</span>
        <VoiceActivitySection {...slot('voice auto: listening')} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">auto · composing</span>
        <VoiceActivitySection {...slot('voice auto: composing')} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">auto · microphone muted</span>
        <VoiceActivitySection {...slot('voice auto: microphone muted')} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">live · talking (media on another page)</span>
        <VoiceActivitySection {...slot('voice live: on')} />
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">manual · recording</span>
        <VoiceActivitySection {...slot('⠹ voice: recording 1:07')} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">manual · transcribing</span>
        <VoiceActivitySection {...slot('voice: transcribing')} />
      </div>

      <div className="flex flex-col gap-2">
        <span className="text-2xs text-po-dim uppercase tracking-widest">microphone owned by another tab</span>
        <VoiceActivitySection {...slot('voice auto: listening', CONFLICT_SESSION)} />
      </div>
    </div>
  ),
};

export const OutbackDailyConfirmation = {
  render: () => (
    <VoiceConfirmation
      mode="daily"
      destination="Research"
      canStart
      onStart={() => undefined}
      onCancel={() => undefined}
    />
  ),
};
export const OutbackLiveConfirmation = {
  render: () => (
    <VoiceConfirmation
      mode="live"
      destination="Research"
      canStart
      onStart={() => undefined}
      onCancel={() => undefined}
    />
  ),
};

function Receipt({ kind }: { kind: VoiceReceiptKind }) {
  return (
    <div className="bg-po-bg p-6">
      <Panel className="max-w-sm p-4">
        <VoiceActivityCard
          receipt={kind}
          state={{ kind: 'daily', view: voiceActivityView('voice auto: listening'), signInHint: false }}
          actions={{ mute: () => undefined, end: () => undefined }}
          pending={false}
          error={null}
        />
      </Panel>
    </div>
  );
}
export const WaitingForCurrentTool = { render: () => <Receipt kind="waiting_for_tool" /> };
export const ExplicitQueue = { render: () => <Receipt kind="queued" /> };
export const TransferHeld = { render: () => <Receipt kind="transfer" /> };
export const ApprovalBlocked = { render: () => <Receipt kind="approval" /> };

function Handoff({ initial }: { initial: 'ready' | 'daily' | 'live' }) {
  const [phase, setPhase] = useState<'ready' | 'daily' | 'live' | 'moved'>(initial);
  const [live, setLive] = useState(initial === 'live');
  const moving = phase === 'live' || phase === 'daily';
  return (
    <div className="min-h-screen bg-po-bg p-6 font-sans text-po-text">
      <Panel className="flex max-w-sm flex-col gap-3 p-4 text-sm">
        <VoiceActivityCard
          state={
            phase === 'moved'
              ? { kind: 'daily', view: voiceActivityView('voice auto: listening'), signInHint: false }
              : { kind: live ? 'live-elsewhere' : 'daily-elsewhere' }
          }
          picker={{ value: live ? 'live' : 'legacy', disabled: false, onPick: (mode) => setLive(mode === 'live') }}
          actions={{ routeLiveHere: () => setPhase('live'), moveDailyWorkHere: () => setPhase('daily') }}
          pending={false}
          error={null}
          handoff={{
            localDeviceId: 'desk',
            localDeviceLabel: 'Desk Mac',
            devices: [],
            select: () => undefined,
            sourceLabel: 'Planning',
            targetLabel: 'Research',
            secondsLeft: 12,
            pending: false,
            transfer: moving
              ? {
                  mode: live ? 'live' : 'dailyWork',
                  phase: live ? 'held' : 'waiting',
                  transferId: 'transfer',
                  sourceSessionId: 'planning',
                  targetSessionId: 'research',
                  targetDeviceId: 'desk',
                  heldCount: live ? 3 : 1,
                  heldBytes: live ? 12288 : undefined,
                  deadlineMs: 12000,
                  terminalOutcome: null,
                }
              : undefined,
            cancel: () => setPhase('ready'),
            moveNow: () => setPhase('moved'),
          }}
        />
      </Panel>
    </div>
  );
}
export const ExplicitMoveControls = { render: () => <Handoff initial="ready" /> };
export const DailyWorkHandoff = { render: () => <Handoff initial="daily" /> };
export const HeldTransferAndLiveBuffer = { render: () => <Handoff initial="live" /> };

function CrossSessionLive({ dark = false }: { dark?: boolean }) {
  return (
    <div
      style={themeCssVariables(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!) as CSSProperties}
      data-theme={dark ? 'po-nord-dark' : 'po-one-light'}
      className="flex flex-col gap-4 bg-po-bg p-4 font-sans text-po-text"
    >
      <div className="flex max-w-sm flex-col gap-1.5">
        <span className="text-xs text-po-dim">Session A (Planning) · owns Live</span>
        <Panel className="flex flex-col gap-2 p-3">
          <div className="flex items-center gap-2">
            <AudioLinesIcon aria-hidden className="size-4 shrink-0 text-po-green" />
            <span className="flex-1 text-sm font-semibold text-po-hi">Voice</span>
            <Kbd className="bg-po-bg">v e</Kbd>
          </div>
          <div className="flex items-center gap-2">
            <Dot tone="green" pulse />
            <span className="flex-1 text-sm font-semibold text-po-hi">Live listening</span>
          </div>
          <p className="text-xs text-po-dim">Bound to Planning.</p>
          <p className="line-clamp-2 rounded-md border border-po-border-soft bg-po-bg px-2 py-1.5 text-xs text-po-text">
            "Summarize the latest test run."
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm">
              Mute
            </Button>
            <Button variant="outline" size="sm">
              Interrupt
            </Button>
            <Button variant="danger-outline" size="sm">
              End
            </Button>
          </div>
        </Panel>
      </div>

      <div className="flex max-w-sm flex-col gap-1.5">
        <span className="text-xs text-po-dim">Session B (Research) · non-owning, no caption leakage</span>
        <Panel className="flex flex-col gap-2 p-3">
          <div className="flex items-center gap-2">
            <AudioLinesIcon aria-hidden className="size-4 shrink-0 text-po-dim" />
            <span className="flex-1 text-sm font-semibold text-po-hi">Voice</span>
            <Kbd className="bg-po-bg">v e</Kbd>
          </div>
          <RadioGroup
            aria-label="Voice for this session"
            value="live"
            disabled
            onValueChange={() => undefined}
            className="grid grid-cols-2 gap-0 rounded-md border border-po-border-soft bg-po-bg"
          >
            <RadioGroupCard
              value="legacy"
              className="min-h-7 border-0 bg-transparent px-2 py-1 text-center text-xs font-medium text-po-hi data-[state=checked]:text-po-green"
            >
              Daily Work
            </RadioGroupCard>
            <RadioGroupCard
              value="live"
              className="min-h-7 border-0 bg-transparent px-2 py-1 text-center text-xs font-medium text-po-hi data-[state=checked]:text-po-green"
            >
              Live
            </RadioGroupCard>
          </RadioGroup>
          <div className="flex items-center gap-2">
            <Dot tone="muted" />
            <span className="flex-1 text-sm font-semibold text-po-hi">Live in another session</span>
          </div>
          <p className="text-xs text-po-dim">
            Currently bound to Planning. Moving Live stops it there and binds future speech to Research.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" size="sm">
              Move Live here
            </Button>
          </div>
        </Panel>
      </div>
    </div>
  );
}

/** Target: navigating A -> B keeps Live bound to A with explicit Move Live here and no caption leakage. */
export const CrossSessionLiveTarget = { render: () => <CrossSessionLive /> };
export const CrossSessionLiveTargetDark = { render: () => <CrossSessionLive dark /> };

/** Production VoiceActivityCard across Step 7 Live states with visible status, detail, and owner-scoped caption. */
export const LiveVoiceProductionStates = {
  render: () => {
    const noop = () => undefined;
    const actions = { mute: noop, interrupt: noop, end: noop, routeLiveHere: noop };
    const picker = { value: 'live' as const, disabled: false, onPick: noop };
    return (
      <div className="flex w-full max-w-sm flex-col gap-4 bg-po-bg p-4">
        <div className="rounded-lg border border-po-border-soft bg-po-panel p-3">
          <span className="mb-2 block text-2xs uppercase tracking-widest text-po-dim">live · listening + caption</span>
          <VoiceActivityCard
            state={{
              kind: 'live',
              realtime: { connection: 'connected', listening: true, speaking: false, muted: false },
              interrupted: false,
            }}
            caption="Where were we on the voice parity plan?"
            picker={picker}
            actions={actions}
            pending={false}
            error={null}
          />
        </div>
        <div className="rounded-lg border border-po-border-soft bg-po-panel p-3">
          <span className="mb-2 block text-2xs uppercase tracking-widest text-po-dim">live · speaking</span>
          <VoiceActivityCard
            state={{
              kind: 'live',
              realtime: { connection: 'connected', listening: true, speaking: true, muted: false },
              interrupted: false,
            }}
            picker={picker}
            actions={actions}
            pending={false}
            error={null}
          />
        </div>
        <div className="rounded-lg border border-po-border-soft bg-po-panel p-3">
          <span className="mb-2 block text-2xs uppercase tracking-widest text-po-dim">live · muted</span>
          <VoiceActivityCard
            state={{
              kind: 'live',
              realtime: { connection: 'connected', listening: false, speaking: false, muted: true },
              interrupted: false,
            }}
            picker={picker}
            actions={actions}
            pending={false}
            error={null}
          />
        </div>
        <div className="rounded-lg border border-po-border-soft bg-po-panel p-3">
          <span className="mb-2 block text-2xs uppercase tracking-widest text-po-dim">
            live · missing realtime (connecting)
          </span>
          <VoiceActivityCard
            state={{ kind: 'live', interrupted: false }}
            picker={picker}
            actions={actions}
            pending={false}
            error={null}
          />
        </div>
        <div className="rounded-lg border border-po-border-soft bg-po-panel p-3">
          <span className="mb-2 block text-2xs uppercase tracking-widest text-po-dim">
            live · elsewhere (no caption leak)
          </span>
          <VoiceActivityCard
            state={{ kind: 'live-elsewhere' }}
            actions={{ routeLiveHere: noop }}
            pending={false}
            error={null}
          />
        </div>
      </div>
    );
  },
};
