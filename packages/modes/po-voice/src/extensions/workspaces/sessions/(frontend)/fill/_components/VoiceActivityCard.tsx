import { t, useT } from '@agimon-ai/po-core/web';
import { Button, Dot, RadioGroup, RadioGroupCard, type DotTone } from '@agimon-ai/po-web-components';

import type { RealtimeBrowserState } from '../../../../../../types/realtime';
import type { VoiceReceiptKind } from '../../../../../../types/voiceReceipt';
import type { VoiceHandoff } from '../../_lib/voiceHandoff';
import type { VoiceActivityView, VoiceTone } from '../_lib/voiceActivityView';
import { VoiceDeviceSelector, VoiceOwnershipView, type VoiceOwnershipViewProps } from './VoiceOwnershipView';
import { VoiceReceipt } from './VoiceReceipt';

export type VoiceMode = 'legacy' | 'live';

/** What the Voice group is showing, in the container's priority order. */
export type VoiceCardState =
  | { kind: 'switching'; mode: VoiceMode }
  | { kind: 'conflict' }
  | { kind: 'daily'; view: VoiceActivityView; signInHint: boolean }
  /** Without `realtime` the Live media runs on another page; only the route is known. */
  | { kind: 'live'; realtime?: RealtimeBrowserState; interrupted: boolean }
  | { kind: 'live-failed'; error: string }
  | { kind: 'live-elsewhere' }
  | { kind: 'daily-elsewhere' }
  | { kind: 'manual'; view: VoiceActivityView }
  | { kind: 'idle'; view: VoiceActivityView };

/** Each action is drawn only when the container supplies it. */
export interface VoiceCardActions {
  mute?: () => void;
  interrupt?: () => void;
  end?: () => void;
  signIn?: () => void;
  useDailyWork?: () => void;
  routeLiveHere?: () => void;
  moveDailyWorkHere?: () => void;
}

export interface VoicePreflightState {
  kind: 'checking' | 'unknown' | 'failed';
  unknownCount?: number;
  onRetry: () => void;
  onStartAnyway?: () => void;
}

export interface VoiceActivityCardProps {
  handoff?: VoiceHandoff;
  receipt?: VoiceReceiptKind;
  fastComputerUse?: import('react').ReactNode;
  state: VoiceCardState;
  /** Owner-scoped ephemeral Live caption from deriveLiveVoicePresentation. */
  caption?: string;
  /** Absent for dictation and on the global fill. */
  picker?: {
    value: VoiceMode;
    disabled: boolean;
    onPick: (mode: VoiceMode) => void;
  };
  actions: VoiceCardActions;
  /** A request is in flight; every control waits for it. */
  pending: boolean;
  error: string | null;
  preflight?: VoicePreflightState;
  ownership?: VoiceOwnershipViewProps['state'];
  ownershipActions?: { takeOver: () => void; retry: () => void };
}

const TONE_DOT: Readonly<Record<VoiceTone, DotTone>> = {
  idle: 'muted',
  live: 'cyan',
  attention: 'yellow',
};
const TONE_TEXT: Readonly<Record<VoiceTone, string>> = {
  idle: 'text-po-dim',
  live: 'text-po-cyan',
  attention: 'text-po-yellow',
};

function Action({
  label,
  onClick,
  pending,
  ...props
}: {
  label: string;
  onClick: (() => void) | undefined;
  pending: boolean;
  'data-testid'?: string;
  'aria-label'?: string;
  'aria-pressed'?: boolean;
  title?: string;
}) {
  if (onClick === undefined) return null;
  return (
    <Button variant="outline" size="md" className="flex-1 text-po-hi" disabled={pending} onClick={onClick} {...props}>
      <span className="first-letter:uppercase">{label}</span>
    </Button>
  );
}

interface Face {
  phase: string;
  tone: VoiceTone;
  pulse: boolean;
  label: string;
  detail: string;
  elapsed?: string;
}

function realtimeDetail(realtime: RealtimeBrowserState | undefined, interrupted: boolean): string {
  if (realtime === undefined) return '';
  if (interrupted)
    return t(
      'voice.ui.outputInterruptedLocallyAndWillStaySilentUntilThisRealtimeSessionEnds',
      'output interrupted locally and will stay silent until this realtime session ends.',
    );
  if (realtime.error) return t('voice.ui.liveMediaUnavailable', 'Live audio is unavailable.');
  if (realtime.speaking) return t('voice.ui.assistantSpeaking', 'assistant speaking');
  if (realtime.muted) return t('voice.ui.microphoneMuted', 'microphone muted');
  if (realtime.listening) return t('voice.ui.microphoneLive', 'microphone live');
  return t('voice.ui.establishingSecureMedia', 'establishing secure media');
}

export function faceOf(state: VoiceCardState): Face {
  switch (state.kind) {
    case 'switching':
      return {
        phase: 'switching',
        tone: 'live',
        pulse: true,
        label:
          state.mode === 'live'
            ? t('voice.controls.switchLive', 'switching to live conversation')
            : t('voice.controls.switchDaily', 'switching to daily work'),
        detail:
          state.mode === 'live'
            ? t(
                'voice.ui.dailyWorkStoppedListeningLiveOpensTheMicrophoneOnceItConnects',
                'daily work stopped listening. Live opens the microphone once it connects.',
              )
            : t(
                'voice.ui.liveHasEndedDailyWorkStartsListeningInAMoment',
                'live has ended. Daily work starts listening in a moment.',
              ),
      };
    case 'conflict':
      return {
        phase: 'conflict',
        tone: 'attention',
        pulse: false,
        label: t('voice.ui.microphoneUnavailable', 'microphone unavailable'),
        detail: t(
          'voice.ui.anotherPoWindowTheDesktopAppOrABrowserTabIsUsingTheMicrophoneCloseThatWindowToUseItHere',
          'another Po window (the desktop app or a browser tab) is using the microphone. Close that window to use it here.',
        ),
      };
    case 'daily':
      return {
        phase: state.view.phase,
        tone: state.view.tone,
        pulse: state.view.active,
        label: state.view.label,
        // The sign-in hint takes the detail line's place, as in the approved design.
        detail:
          state.view.detail ||
          (state.view.phase === 'listening' && !state.signInHint
            ? t('voice.ui.speakWheneverYouAreReady', 'speak whenever you are ready')
            : ''),
      };
    case 'live': {
      const connection = state.realtime?.connection ?? 'connecting';
      const live = connection === 'connected';
      return {
        phase: `realtime-${connection}`,
        tone: live ? 'live' : 'attention',
        pulse: live,
        label: live
          ? t('voice.controls.talking', 'talking')
          : t('voice.ui.connectingLiveConversation', 'connecting live conversation'),
        detail: realtimeDetail(state.realtime, state.interrupted),
      };
    }
    case 'live-failed':
      return {
        phase: 'realtime-failed',
        tone: 'attention',
        pulse: false,
        label: t('voice.ui.liveCouldNotConnect', 'live could not connect'),
        detail: state.error,
      };
    case 'live-elsewhere':
      return {
        phase: 'live-elsewhere',
        tone: 'idle',
        pulse: false,
        label: t('voice.ui.liveIsTalkingInAnotherSession', 'live is talking in another session'),
        detail: '',
      };
    case 'daily-elsewhere':
      return {
        phase: 'daily-elsewhere',
        tone: 'idle',
        pulse: false,
        label: t('voice.ui.dailyWorkIsListeningInAnotherSession', 'daily work is listening in another session'),
        detail: '',
      };
    case 'manual':
    case 'idle':
      return {
        phase: state.view.phase,
        tone: state.view.tone,
        pulse: state.view.active,
        label: state.view.label,
        detail: state.view.detail,
        elapsed: state.view.elapsed,
      };
  }
}

export function VoiceActivityCard(props: VoiceActivityCardProps) {
  const t = useT();
  const { handoff, state, ownership } = props;
  const active = state.kind === 'daily' || state.kind === 'live';
  const elsewhere = state.kind === 'daily-elsewhere' || state.kind === 'live-elsewhere';
  const transfer = handoff?.transfer;
  const moving = transfer?.terminalOutcome === null;
  const deviceName = ownership?.deviceName ?? handoff?.localDeviceLabel;
  const canSelect =
    !moving &&
    (active || elsewhere) &&
    (!ownership || ownership.kind === 'deviceLive') &&
    handoff?.mode &&
    handoff.devices.length > 0;
  const destination = moving
    ? (handoff?.devices.find((device) => device.logicalDeviceId === transfer.targetDeviceId)?.label ??
      (transfer.targetDeviceId === handoff?.localDeviceId ? deviceName : undefined))
    : (handoff?.selected?.label ?? deviceName);
  const heading = [handoff?.targetLabel, destination].filter(Boolean).join(' · ');
  return (
    <>
      {(elsewhere || moving) && heading && <h2 className="text-base font-semibold text-po-hi">{heading}</h2>}
      {moving && handoff && <VoiceTransferProgress handoff={handoff} />}
      {(!moving || active || ownership) && <VoiceActivityCardBody {...props} />}
      {props.receipt && !ownership && active && <VoiceReceipt kind={props.receipt} />}
      {canSelect && handoff ? (
        <div className="mt-3 flex flex-col gap-3 text-sm">
          <VoiceDeviceSelector handoff={handoff} deviceName={deviceName} />
        </div>
      ) : null}
      {handoff?.error && (
        <p role="alert" className="text-sm text-po-red">
          {t('voice.move.failed', 'Could not move Voice. Check the destination and try again.')}
        </p>
      )}
    </>
  );
}

function VoiceTransferProgress({ handoff }: { handoff: VoiceHandoff }) {
  const t = useT();
  const { transfer, secondsLeft, cancel, moveNow, pending } = handoff;
  if (!transfer) return null;
  const live = transfer.mode === 'live';
  const waiting = !live && transfer.phase === 'waiting';
  const source = handoff.sourceLabel ?? transfer.sourceSessionId;
  const target = handoff.targetLabel ?? transfer.targetSessionId;
  const disabled = pending || secondsLeft <= 0;
  return (
    <>
      <p>
        {live
          ? t('voice.move.live', 'Moving Live from {source} to {target}', {
              source,
              target,
            })
          : t('voice.move.daily', 'Moving Daily Work from {source} to {target}', { source, target })}
      </p>
      {(live || waiting) && (
        <div aria-live="polite" className="flex flex-col gap-1 rounded-md bg-po-bg p-3">
          {live ? (
            <>
              <strong className="text-po-hi">
                {t('voice.move.held', '{count} of 16 requests held', {
                  count: transfer.heldCount,
                })}
              </strong>
              <p>
                {transfer.heldBytes === undefined
                  ? t('voice.move.resume', 'Requests resume when the move finishes.')
                  : t('voice.move.used', '{used} of 64 KiB used. Requests resume when the move finishes.', {
                      used: Math.ceil(transfer.heldBytes / 1024),
                    })}
              </p>
            </>
          ) : (
            <>
              <strong className="text-po-hi">{t('voice.receipt.waiting', 'Waiting for current tool')}</strong>
              <p>
                {t(
                  'voice.move.deadline',
                  '{seconds} seconds left. If the tool is still running, Daily Work stays in {source}.',
                  { seconds: secondsLeft, source },
                )}
              </p>
            </>
          )}
        </div>
      )}
      {waiting && moveNow && (
        <p>{t('voice.move.leaveTool', 'Move now to leave the tool running in {source}.', { source })}</p>
      )}
      <div className="flex flex-wrap gap-2">
        {waiting && moveNow && (
          <Button variant="primary" disabled={disabled} onClick={moveNow}>
            {t('voice.move.now', 'Move now')}
          </Button>
        )}
        {cancel && (
          <Button disabled={disabled} onClick={cancel}>
            {t('voice.move.cancel', 'Cancel move')}
          </Button>
        )}
      </div>
    </>
  );
}

function VoiceActivityCardBody({
  receipt,
  handoff,
  fastComputerUse,
  state,
  caption,
  picker,
  actions,
  pending,
  error,
  preflight,
  ownership,
  ownershipActions,
}: VoiceActivityCardProps) {
  const t = useT();
  if (ownership)
    return (
      <>
        <VoiceOwnershipView
          state={ownership}
          receipt={receipt}
          takeOver={ownershipActions?.takeOver}
          retry={ownershipActions?.retry}
          mute={actions.mute}
          end={actions.end}
          pending={pending}
          error={error}
        />
        {fastComputerUse}
      </>
    );
  const face = faceOf(state);
  const dailyMuted = state.kind === 'daily' && state.view.microphoneMuted;
  const liveMuted = state.kind === 'live' && state.realtime?.muted === true;
  const muteLabel = dailyMuted || liveMuted ? t('voice.controls.unmute', 'unmute') : t('voice.controls.mute', 'mute');
  const moveHere = state.kind === 'live-elsewhere' ? actions.routeLiveHere : actions.moveDailyWorkHere;
  const failed = state.kind === 'live-failed';
  // The sign-in hint replaces the listening detail; both at once read as two instructions.
  const signInHint = state.kind === 'daily' && state.signInHint;
  return (
    <div data-testid="voice-activity" data-voice-phase={face.phase} className="flex flex-col gap-2 px-1">
      {picker === undefined ? null : (
        <RadioGroup
          aria-label={t('voice.ui.voiceForThisSession', 'Voice for this session')}
          value={picker.value}
          disabled={picker.disabled || pending}
          onValueChange={(next) => picker.onPick(next as VoiceMode)}
          className="grid grid-cols-2 gap-0 rounded-md border border-po-border-soft bg-po-panel"
        >
          <RadioGroupCard
            value="legacy"
            data-testid="voice-pick-legacy"
            className="min-h-8 border-0 bg-transparent px-2 py-1 text-center text-base font-medium text-po-hi data-[state=checked]:text-po-green"
          >
            {t('voice.outback.daily', 'Daily Work')}
          </RadioGroupCard>
          <RadioGroupCard
            value="live"
            data-testid="voice-pick-live"
            className="min-h-8 border-0 bg-transparent px-2 py-1 text-center text-base font-medium text-po-hi data-[state=checked]:text-po-green"
          >
            {t('voice.ui.live', 'Live')}
          </RadioGroupCard>
        </RadioGroup>
      )}
      <span aria-live="polite" className="flex min-w-0 items-center gap-2">
        <Dot tone={TONE_DOT[face.tone]} pulse={face.pulse} />
        <span data-testid="voice-label" className={`flex-1 truncate text-base font-semibold ${TONE_TEXT[face.tone]}`}>
          {handoff?.muted && (state.kind === 'daily-elsewhere' || state.kind === 'live-elsewhere')
            ? t('voice.move.muted', 'Voice is muted in another session')
            : face.label}
        </span>
        {face.elapsed ? (
          <span data-testid="voice-elapsed" className="shrink-0 text-sm tabular-nums text-po-yellow">
            {face.elapsed}
          </span>
        ) : null}
      </span>
      {state.kind === 'daily' || state.kind === 'live' ? (
        <span className="flex flex-wrap gap-3">
          <Action
            label={muteLabel}
            onClick={actions.mute}
            pending={pending}
            aria-pressed={dailyMuted || liveMuted}
            {...(state.kind === 'daily'
              ? {
                  'data-testid': 'voice-autonomous-microphone-toggle',
                  'aria-label': dailyMuted
                    ? t('voice.controls.unmuteAutonomous', 'unmute autonomous voice microphone')
                    : t('voice.controls.muteAutonomous', 'mute autonomous voice microphone'),
                  title: dailyMuted
                    ? t('voice.controls.unmuteAutonomous', 'unmute autonomous voice microphone')
                    : t('voice.controls.muteAutonomous', 'mute autonomous voice microphone'),
                }
              : {})}
          />
          <Action
            label={t('voice.ui.interrupt', 'interrupt')}
            onClick={state.kind === 'live' ? actions.interrupt : undefined}
            pending={pending}
            title={t(
              'voice.ui.interruptLocalOutputOutputStaysSilentUntilThisRealtimeSessionEnds',
              'Interrupt local output. Output stays silent until this realtime session ends.',
            )}
          />
          <Action
            label={t('voice.outback.end', 'End voice')}
            onClick={actions.end}
            pending={pending}
            data-testid="voice-end"
          />
        </span>
      ) : null}
      {face.detail && !signInHint ? (
        <span
          data-testid="voice-detail"
          role={failed ? 'alert' : undefined}
          className="text-sm leading-relaxed text-po-dim"
        >
          {failed && actions.useDailyWork !== undefined
            ? t('voice.controls.keepTalking', '{detail} You can keep talking with daily work.', { detail: face.detail })
            : face.detail}
        </span>
      ) : null}
      {caption && state.kind === 'live' ? (
        <p
          data-testid="voice-live-caption"
          aria-live="polite"
          className="line-clamp-2 rounded-md border border-po-border-soft bg-po-bg px-2 py-1.5 text-xs text-po-text"
        >
          {caption}
        </p>
      ) : null}
      {signInHint ? (
        <span className="flex flex-col items-start gap-2">
          <span data-testid="voice-sign-in-hint" className="text-sm leading-relaxed text-po-dim">
            {t(
              'voice.ui.liveNeedsYourCodexSignInDailyWorkKeepsListeningMeanwhile',
              'live needs your OpenAI Codex sign-in. Daily work keeps listening meanwhile.',
            )}
          </span>
          {actions.signIn === undefined ? null : (
            <Button
              variant="outline"
              size="sm"
              className="min-h-11"
              data-testid="voice-sign-in"
              onClick={actions.signIn}
            >
              {t('voice.ui.signInOnHost', 'Sign in')}
            </Button>
          )}
        </span>
      ) : null}
      <VoicePreflight pending={pending} preflight={preflight} />
      {failed ? (
        <span className="flex flex-wrap gap-1.5">
          <Action
            label={t('voice.ui.useDailyWork', 'use daily work')}
            onClick={actions.useDailyWork}
            pending={pending}
            data-testid="voice-use-daily"
          />
          <Action label={t('voice.ui.end', 'end')} onClick={actions.end} pending={pending} data-testid="voice-end" />
        </span>
      ) : null}
      {!handoff?.selected && (state.kind === 'live-elsewhere' || state.kind === 'daily-elsewhere') ? (
        <span className="flex">
          <Button
            variant="subtle"
            size="xs"
            disabled={pending || !moveHere}
            onClick={moveHere}
            data-testid={state.kind === 'live-elsewhere' ? 'voice-global-live-transfer' : 'voice-daily-move'}
          >
            {state.kind === 'live-elsewhere'
              ? t('voice.ui.moveLiveHere', 'move Live here')
              : t('voice.ui.moveDailyWorkHere', 'move daily work here')}
          </Button>
        </span>
      ) : null}
      {fastComputerUse}
      {error === null ? null : (
        <span role="alert" className="text-sm leading-relaxed text-po-yellow">
          {error}
        </span>
      )}
    </div>
  );
}

export function VoicePreflight({ pending, preflight }: Pick<VoiceActivityCardProps, 'pending' | 'preflight'>) {
  const t = useT();
  return (
    <>
      {' '}
      {preflight?.kind === 'checking' ? (
        <output data-testid="voice-preflight-checking" className="text-sm text-po-dim">
          {t('voice.ui.checkingLiveSignIn', 'Checking Live sign-in…')}
        </output>
      ) : null}
      {preflight?.kind === 'failed' || preflight?.kind === 'unknown' ? (
        <div
          data-testid={`voice-preflight-${preflight.kind}`}
          className="flex flex-col items-start gap-2 rounded-md border border-po-border-soft bg-po-panel/50 p-2.5"
        >
          <p role="alert" className="text-sm leading-relaxed text-po-yellow">
            {preflight.kind === 'failed'
              ? t('voice.ui.liveStatusFailed', 'Live status check failed.')
              : t('voice.ui.liveStatusUnknown', 'Po could not confirm Live sign-in.')}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              className="min-h-11"
              data-testid="voice-preflight-retry"
              disabled={pending}
              onClick={preflight.onRetry}
            >
              {t('voice.ui.retryLiveStatus', 'Try again')}
            </Button>
            {preflight.kind === 'unknown' && (preflight.unknownCount ?? 0) >= 2 && preflight.onStartAnyway ? (
              <Button
                variant="outline"
                size="sm"
                className="min-h-11"
                data-testid="voice-preflight-start-anyway"
                disabled={pending}
                onClick={preflight.onStartAnyway}
              >
                {t('voice.ui.startLiveAnyway', 'Try starting Live anyway')}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </>
  );
}
