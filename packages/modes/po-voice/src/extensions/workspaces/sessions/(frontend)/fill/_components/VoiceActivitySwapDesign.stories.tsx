import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import {
  ActivityIcon,
  AudioLinesIcon,
  Badge,
  Button,
  Dot,
  Kbd,
  RadioGroup,
  RadioGroupCard,
  type DotTone,
} from '@agimon-ai/po-web-components';
import type { CSSProperties, ReactNode } from 'react';

import { voiceActivityView } from '../_lib/voiceActivityView';
import { VoiceActivityCard, type VoiceActivityCardProps } from './VoiceActivityCard';

/**
 * Switching between live and daily-work voice inside a session, from the
 * Voice group on the activity rail. Renders the real card with fixtures.
 *
 * The group shows only while voice runs somewhere; idle start stays on v e.
 * Picking the other side while voice runs here stops it and starts the other.
 * Elsewhere, the picker is read-only and an explicit button moves voice here.
 */

const noop = () => undefined;
const listening = voiceActivityView('voice auto: listening');

/** A copy of the host's activity group frame, so the body is seen where it lives. */
function HostGroupFrame({ active, children }: { active: boolean; children: ReactNode }) {
  return (
    <div className="flex shrink-0 gap-3 rounded-lg border border-po-border-soft px-4 py-4">
      <ActivityIcon aria-hidden className={`mt-0.5 size-5 shrink-0 ${active ? 'text-po-yellow' : 'text-po-hi'}`} />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <span className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-left text-base font-semibold text-po-hi">Voice</span>
          <Kbd className="bg-po-bg">v e</Kbd>
        </span>
        {children}
      </div>
    </div>
  );
}

const card = (
  props: Omit<VoiceActivityCardProps, 'pending' | 'error'> & Partial<Pick<VoiceActivityCardProps, 'error'>>,
): VoiceActivityCardProps => ({
  pending: false,
  error: null,
  ...props,
});

const STATES: ReadonlyArray<{ caption: string; active: boolean; props: VoiceActivityCardProps }> = [
  {
    caption: 'Daily work listening',
    active: true,
    props: card({
      state: { kind: 'daily', view: listening, signInHint: false },
      picker: { value: 'legacy', disabled: false, onPick: noop },
      actions: { mute: noop, end: noop },
    }),
  },
  {
    caption: 'Live conversation',
    active: true,
    props: card({
      state: {
        kind: 'live',
        realtime: { connection: 'connected', listening: true, speaking: false, muted: false },
        interrupted: false,
      },
      picker: { value: 'live', disabled: false, onPick: noop },
      actions: { mute: noop, interrupt: noop, end: noop },
    }),
  },
  {
    caption: 'Switching from daily work to live',
    active: true,
    props: card({
      state: { kind: 'switching', mode: 'live' },
      picker: { value: 'live', disabled: true, onPick: noop },
      actions: {},
    }),
  },
  {
    // No switch happened, so the picker stays on daily work.
    caption: 'Live picked, not signed in',
    active: true,
    props: card({
      state: { kind: 'daily', view: listening, signInHint: true },
      picker: { value: 'legacy', disabled: false, onPick: noop },
      actions: { mute: noop, end: noop, signIn: noop },
    }),
  },
  {
    caption: 'Live failed to connect',
    active: false,
    props: card({
      state: { kind: 'live-failed', error: 'the live provider did not answer.' },
      picker: { value: 'live', disabled: false, onPick: noop },
      actions: { useDailyWork: noop, end: noop },
    }),
  },
  {
    caption: 'Live in another session',
    active: false,
    props: card({
      state: { kind: 'live-elsewhere' },
      picker: { value: 'live', disabled: true, onPick: noop },
      actions: { routeLiveHere: noop },
    }),
  },
  {
    // The move was refused before Live left the other session, so it is still there and the button retries.
    caption: 'Moving Live here failed',
    active: false,
    props: card({
      state: { kind: 'live-elsewhere' },
      picker: { value: 'live', disabled: true, onPick: noop },
      actions: { routeLiveHere: noop },
      error: 'Voice transfer failed: Pi Voice agent request failed with HTTP 503. Live stays where it was.',
    }),
  },
  {
    caption: 'Daily work in another session',
    active: false,
    props: card({
      state: { kind: 'daily-elsewhere' },
      picker: { value: 'legacy', disabled: true, onPick: noop },
      actions: { moveDailyWorkHere: noop },
    }),
  },
];

const meta = {
  title: 'Voice/Activity swap design',
  component: VoiceActivityCard,
  tags: ['style-system', 'mockup'],
};

export default meta;

function Gallery({ states }: { states: typeof STATES }) {
  return (
    <div className="flex w-[340px] flex-col gap-5 bg-po-bg p-4">
      {states.map(({ caption, active, props }) => (
        <div key={caption} className="flex flex-col gap-1.5">
          <span className="text-sm text-po-dim">{caption}</span>
          <HostGroupFrame active={active}>
            <VoiceActivityCard {...props} />
          </HostGroupFrame>
        </div>
      ))}
    </div>
  );
}

export const Playground = {
  render: () => <Gallery states={STATES} />,
};

/** The session Live is on keeps the talking card; every other session offers an explicit move. */
export const LiveElsewhere = {
  render: () => (
    <Gallery
      states={STATES.filter(({ caption }) =>
        ['Live conversation', 'Live in another session', 'Moving Live here failed'].includes(caption),
      )}
    />
  ),
};

interface TargetMatrixItem {
  caption: string;
  mode: 'live' | 'daily';
  dotTone: DotTone;
  pulse?: boolean;
  label: string;
  detail: string;
  captionText?: string;
  badge?: string;
  toneClass?: string;
  actions: readonly string[];
  disabledPicker?: boolean;
}

const TARGET_STATES: readonly TargetMatrixItem[] = [
  {
    caption: 'Connecting (distinct from connected)',
    mode: 'live',
    dotTone: 'yellow',
    pulse: true,
    label: 'Live connecting',
    detail: 'Waiting for media and session route acknowledgement.',
    actions: ['Cancel'],
  },
  {
    caption: 'Listening (status visible, not sr-only)',
    mode: 'live',
    dotTone: 'green',
    pulse: true,
    label: 'Live listening',
    detail: 'Bound to Research.',
    captionText: '"Where were we on the voice parity plan?"',
    actions: ['Mute', 'Interrupt', 'End'],
  },
  {
    caption: 'Speaking with ephemeral caption',
    mode: 'live',
    dotTone: 'green',
    pulse: true,
    label: 'Live speaking',
    detail: 'Replying in Research.',
    captionText: 'Step 1 telemetry is in place. Next is reviewing the Step 2 web story targets.',
    actions: ['Mute', 'Interrupt', 'End'],
  },
  {
    caption: 'Muted',
    mode: 'live',
    dotTone: 'muted',
    label: 'Live muted',
    detail: 'Microphone muted. Bound to Research.',
    actions: ['Unmute', 'End'],
  },
  {
    caption: 'Interrupted',
    mode: 'live',
    dotTone: 'yellow',
    label: 'Live interrupted',
    detail: 'Playback stopped. Ready to listen.',
    actions: ['Mute', 'End'],
  },
  {
    caption: 'Delegating work to session',
    mode: 'live',
    dotTone: 'green',
    pulse: true,
    label: 'Live working',
    detail: 'Checking files in Research.',
    badge: 'delegating',
    captionText: '"Continue that"',
    actions: ['Mute', 'Interrupt', 'End'],
  },
  {
    caption: 'Awaiting app-only approval',
    mode: 'live',
    dotTone: 'magenta',
    label: 'Approval needed',
    detail: 'Approve tool action in Research.',
    badge: 'app only',
    toneClass: 'text-po-magenta',
    captionText: 'Spoken assent cannot approve tools.',
    actions: ['Open approval', 'End'],
  },
  {
    caption: 'Reconnecting',
    mode: 'live',
    dotTone: 'yellow',
    pulse: true,
    label: 'Live reconnecting',
    detail: 'Recovering audio connection. Work stays bound to Research.',
    actions: ['End'],
  },
  {
    caption: 'Failed',
    mode: 'live',
    dotTone: 'red',
    label: 'Live failed to connect',
    detail: 'The live provider did not answer.',
    toneClass: 'text-po-red',
    actions: ['Use Daily Work', 'End'],
  },
  {
    caption: 'Daily Work listening (visible status)',
    mode: 'daily',
    dotTone: 'cyan',
    pulse: true,
    label: 'Daily Work listening',
    detail: 'Session microphone active.',
    actions: ['Mute', 'End'],
  },
];

function TargetVoiceStateCard({ item }: { item: TargetMatrixItem }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-xs text-po-dim">{item.caption}</span>
      <section className="flex shrink-0 gap-2.5 rounded-lg border border-po-border-soft bg-po-panel px-3 py-3">
        <AudioLinesIcon
          aria-hidden
          className={`mt-0.5 size-4 shrink-0 ${item.dotTone === 'red' ? 'text-po-red' : item.dotTone === 'magenta' ? 'text-po-magenta' : item.dotTone === 'muted' ? 'text-po-dim' : 'text-po-green'}`}
        />
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-sm font-semibold text-po-hi">Voice</span>
            <Kbd className="bg-po-bg">v e</Kbd>
          </div>

          <RadioGroup
            aria-label="Voice for this session"
            value={item.mode === 'live' ? 'live' : 'legacy'}
            disabled={item.disabledPicker}
            onValueChange={noop}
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

          <div className="flex min-w-0 items-center gap-2">
            <Dot tone={item.dotTone} pulse={item.pulse} />
            <span className={`min-w-0 flex-1 truncate text-sm font-semibold ${item.toneClass ?? 'text-po-hi'}`}>
              {item.label}
            </span>
            {item.badge ? <Badge tone={item.dotTone === 'magenta' ? 'magenta' : 'green'}>{item.badge}</Badge> : null}
          </div>

          <p className="text-xs text-po-dim">{item.detail}</p>

          {item.captionText ? (
            <p className="line-clamp-2 rounded-md border border-po-border-soft bg-po-bg px-2 py-1.5 text-xs text-po-text">
              {item.captionText}
            </p>
          ) : null}

          <div className="flex flex-wrap gap-2">
            {item.actions.map((action) => (
              <Button
                key={action}
                variant={action === 'End' ? 'danger-outline' : action === 'Open approval' ? 'primary' : 'outline'}
                size="sm"
              >
                {action}
              </Button>
            ))}
          </div>
        </div>
      </section>
    </div>
  );
}

function TargetMatrix({ dark = false, subset }: { dark?: boolean; subset?: readonly TargetMatrixItem[] }) {
  const items = subset ?? TARGET_STATES;
  return (
    <div
      style={themeCssVariables(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!) as CSSProperties}
      data-theme={dark ? 'po-nord-dark' : 'po-one-light'}
      className="flex w-full max-w-sm flex-col gap-4 bg-po-bg p-4 font-sans text-po-text"
    >
      {items.map((item) => (
        <TargetVoiceStateCard key={item.caption} item={item} />
      ))}
    </div>
  );
}

/** Target: full Live and Daily Work state matrix with visible status dot, label, detail, and bounded caption. */
export const LiveStateMatrix = {
  render: () => <TargetMatrix />,
};

export const LiveStateMatrixDark = {
  render: () => <TargetMatrix dark />,
};

export const CaptionAndDelegation = {
  render: () => (
    <TargetMatrix
      subset={TARGET_STATES.filter((state) =>
        [
          'Listening (status visible, not sr-only)',
          'Speaking with ephemeral caption',
          'Delegating work to session',
          'Awaiting app-only approval',
        ].includes(state.caption),
      )}
    />
  ),
};

export const CaptionAndDelegationDark = {
  render: () => (
    <TargetMatrix
      dark
      subset={TARGET_STATES.filter((state) =>
        [
          'Listening (status visible, not sr-only)',
          'Speaking with ephemeral caption',
          'Delegating work to session',
          'Awaiting app-only approval',
        ].includes(state.caption),
      )}
    />
  ),
};
