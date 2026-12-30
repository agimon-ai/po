import { formatCollisionAwareShortIds, useT } from '@agimon-ai/po-core/web';
import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  AnsiLine,
  Badge,
  Button,
  CheckIcon,
  CopyIcon,
  Input,
  StatusBadge,
  StreamCursor,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
  useMemo,
} from 'react';

import {
  STEP_ACTIVITY_SCOPE,
  STEP_PANE_REF_KIND,
  STEP_SESSION_REF_KIND,
  type WorkflowRunView,
  type WorkflowStepRefView,
  type WorkflowStepView,
} from '../../../../../types/webWorkflows';
import type { WorkflowTerminalCapabilitiesView } from '../../../../../types/webWorkflowTerminal';
import { currentAgentStep, stepSpec, readable, guidance } from '../_lib/childWorkflow';
import { createKeySender } from '../_lib/keySender';
import { followScreen, releaseControl, sendKeys, steerStep, takeControl } from '../_lib/terminalApi';
import { useStepTarget } from '../_lib/useStepTarget';
import { canControlRun } from '../_lib/workflowActivity';
import { runState, statusToneForState, workflowStateLabel } from '../_lib/workflowRunPresentation';
import { workflowRunsChannel, workflows } from '../_lib/workflowsStore';
import { StepDynamicRuns } from './StepDynamicRuns';

/** The tab id doubles as the URL segment, so it stays plain and unique across plugins. */
const TAB_ID_PREFIX = 'workflows-step-';
/** Keys that mean something to a terminal but nothing to a text field. */
const CONTROL_KEYS: Readonly<Record<string, string>> = {
  Enter: '\r',
  Backspace: '\x7f',
  Tab: '\t',
  Escape: '\x1b',
  ArrowUp: '\x1b[A',
  ArrowDown: '\x1b[B',
  ArrowRight: '\x1b[C',
  ArrowLeft: '\x1b[D',
};
const CTRL_C = '\x03';
const CTRL_D = '\x04';
const CTRL_A_CODE = 64;

export interface StepTabTarget {
  workspace: string;
  runKey: string;
  /** The job and step the reader clicked, which the header names. */
  job: string;
  step?: string;
}

function stepTabId(target: StepTabTarget): string {
  return `${TAB_ID_PREFIX}${target.workspace}-${target.runKey}-${target.job}${target.step === undefined ? '' : `-${target.step}`}`.replace(
    /[^\w-]+/g,
    '-',
  );
}

/** The temporary tab for one step; the host keeps this panel while the tab is open. */
export function stepTerminalTab(run: WorkflowRunView, job: string, step?: string): TransientTab {
  const target: StepTabTarget = {
    workspace: run.workspace,
    runKey: run.routeKey ?? run.runKey,
    job,
    ...(step === undefined ? {} : { step }),
  };
  const label = step ?? job;
  const ref = stepSessionRef(run, target);
  return {
    id: stepTabId(target),
    targetSessionId: ref?.id,
    activityScope: STEP_ACTIVITY_SCOPE,
    retainComposer: false,
    presentation: ref ? 'childConversation' : undefined,
    label: `${run.displayName} › ${label}`,
    panel: (props: WebPluginSlotProps) => <StepTerminalPanel {...props} target={target} knownSession={ref?.id} />,
  };
}

/**
 * A step that ran as its own agent session opens that session, with its own conversation, Activity
 * and Context. A command step has no session, so its terminal opens in a tab here as before.
 */
export function openStep(
  run: WorkflowRunView,
  job: string,
  step: string | undefined,
  { openSession, openTransientTab }: Pick<WebPluginSlotProps, 'openSession' | 'openTransientTab'>,
): void {
  const ref = stepSessionRef(run, {
    workspace: run.workspace,
    runKey: run.routeKey ?? run.runKey,
    job,
    ...(step === undefined ? {} : { step }),
  });
  if (ref !== undefined && openSession !== undefined) openSession(ref.id);
  else openTransientTab(stepTerminalTab(run, job, step));
}
/**
 * The child session a customRun step ran as, when the tab shows one.
 *
 * A step tab follows that step. A job tab follows the job's latest step only,
 * so a job that moved on to a command step shows its terminal again.
 */
/** The step a tab points at: the named one, or the job's last step when it names none. */
function targetStep(run: WorkflowRunView | undefined, target: StepTabTarget): WorkflowStepView | undefined {
  const steps = run?.jobs.find((job) => job.name === target.job)?.steps ?? [];
  return target.step === undefined ? steps.at(-1) : steps.find((candidate) => candidate.name === target.step);
}

/** The pane of the step a tab points at, so a parallel group's steps each read their own. */
export function stepPaneId(run: WorkflowRunView | undefined, target: StepTabTarget): string | undefined {
  const ref = targetStep(run, target)?.ref;
  return ref?.kind === STEP_PANE_REF_KIND ? ref.id : undefined;
}

export function stepSessionRef(
  run: WorkflowRunView | undefined,
  target: StepTabTarget,
): WorkflowStepRefView | undefined {
  const step = targetStep(run, target);
  return step?.ref?.kind === STEP_SESSION_REF_KIND ? step.ref : undefined;
}

function ScreenLine({ line }: { line: string }) {
  // A blank row still has to hold the grid open, so an empty line keeps its
  // height rather than collapsing the screen by one row.
  if (line.length === 0) return <span className="block h-[15px]" />;
  return <AnsiLine line={line} className="block whitespace-pre" />;
}

/** The run, job and step the tab was opened from, with the step's status and any controls. */
function StepHeader({
  run,
  target,
  children,
}: {
  run: WorkflowRunView | undefined;
  target: StepTabTarget;
  children?: ReactNode;
}) {
  const t = useT();
  const step = targetStep(run, target);
  const badgeState = step?.status ?? (run === undefined ? undefined : runState(run));
  return (
    <div data-testid="step-terminal-head" className="flex flex-wrap items-center gap-2.5 pb-3">
      <span className="shrink-0 truncate text-base font-semibold text-po-hi">{run?.displayName ?? target.runKey}</span>
      <span className="text-xs text-po-faint">›</span>
      <span className="shrink-0 truncate text-base font-semibold text-po-hi">{target.job}</span>
      {target.step === undefined ? null : (
        <>
          <span className="text-xs text-po-faint">›</span>
          <span className="min-w-0 truncate text-base text-po-text">{target.step}</span>
        </>
      )}
      {badgeState === undefined ? null : (
        <StatusBadge
          tone={statusToneForState(badgeState)}
          data-testid="step-terminal-stage"
          data-step-status={badgeState}
        >
          {workflowStateLabel(t, badgeState)}
        </StatusBadge>
      )}
      <span className="min-w-0 flex-1" />
      {children}
    </div>
  );
}

function SteerBar({ onSteer }: { onSteer: (message: string) => Promise<{ error?: string }> }) {
  const t = useT();
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'error'; text: string }>();

  const send = async (): Promise<void> => {
    const message = draft.trim();
    if (message === '' || sending) return;
    setSending(true);
    setFeedback(undefined);
    const result = await onSteer(message);
    setSending(false);
    if (result.error !== undefined) {
      setFeedback({ kind: 'error', text: result.error });
      return;
    }
    setDraft('');
    setFeedback({ kind: 'ok', text: t('workflow.ui.steerSent', 'Guidance sent to step.') });
  };

  return (
    <form
      data-testid="step-steer-form"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
      className="flex flex-col gap-1.5 pt-2.5"
    >
      <div className="flex items-center gap-2">
        <Input
          size="sm"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          disabled={sending}
          placeholder={t('workflow.ui.steerPlaceholder', 'Send guidance to the running step…')}
          aria-label={t('workflow.ui.steerStep', 'Steer step')}
          data-testid="step-steer-input"
          className="min-w-0 flex-1"
        />
        <Button
          type="submit"
          size="xs"
          variant="outline"
          disabled={sending || draft.trim() === ''}
          loading={sending}
          data-testid="step-steer-send"
        >
          {t('workflow.ui.steer', 'Steer')}
        </Button>
      </div>
      {feedback === undefined ? null : (
        <span
          role={feedback.kind === 'error' ? 'alert' : 'status'}
          data-testid="step-steer-feedback"
          className={feedback.kind === 'error' ? 'text-sm text-po-red' : 'text-sm text-po-dim'}
        >
          {feedback.text}
        </span>
      )}
    </form>
  );
}

/**
 * One step of a run: the agent conversation for a customRun step, else the run's terminal.
 *
 * A customRun step runs as a child session, so its real messages replace the
 * screen a shell step would paint. The session outlives the step, so a
 * finished step still reads back.
 */
export function StepTerminalPanel(props: WebPluginSlotProps & { target: StepTabTarget; knownSession?: string }) {
  const t = useT();
  const { sessionId, canInteract, target, renderSessionTranscript, knownSession, holdSessionChannels, openSession } =
    props;
  const runs = useStore(workflows.store, (state) => workflows.select(state, sessionId).runs);
  const run = runs.find(
    (candidate) =>
      candidate.workspace === target.workspace && (candidate.routeKey ?? candidate.runKey) === target.runKey,
  );
  const sessionTarget = targetStep(run, target) === undefined ? knownSession : stepSessionRef(run, target)?.id;
  const running = run?.stage === 'running' && targetStep(run, target)?.status === 'running';
  const refresh = useStepTarget(props, stepTabId(target), sessionTarget, workflowRunsChannel);
  if (sessionTarget) {
    const footer = (
      <StepDynamicRuns
        stepSessionId={sessionTarget}
        holdSessionChannels={holdSessionChannels}
        surfaceVisible={props.surfaceVisible}
        openSession={openSession}
      />
    );
    const send = (message: string, expectedRunId: string) =>
      steerStep(target.workspace, target.runKey, message, sessionId, sessionTarget, { expectedRunId });
    if (props.renderChildConversation)
      return (
        <>
          {props.renderChildConversation(
            stepSpec(
              props,
              sessionTarget,
              run,
              () => currentAgentStep(workflows.select(workflows.store.state, sessionId).runs, target, sessionTarget),
              target.step ?? target.job,
              formatCollisionAwareShortIds([sessionTarget]).get(sessionTarget)!,
              footer,
              send,
              refresh,
              t,
            ),
          )}
        </>
      );
    if (
      !renderSessionTranscript ||
      (props.resolveSessionLiveStatus &&
        (!readable(props.resolveSessionLiveStatus(sessionTarget)) || !readable(props.ownerLiveStatus)))
    )
      return null;
    return (
      <div data-testid="step-conversation-panel" className="flex min-h-0 flex-1 flex-col px-[26px] py-[18px]">
        <StepHeader run={run} target={target}>
          <Badge size="xs" tone="blue" data-testid="step-conversation-session">
            {t('workflow.ui.agentSession.lowercase', 'agent session')}
          </Badge>
          {openSession === undefined ? null : (
            <Button
              variant="outline"
              size="xs"
              data-testid="step-open-session"
              onClick={() => openSession(sessionTarget)}
            >
              {t('workflow.ui.openSession', 'Open session')}
            </Button>
          )}
        </StepHeader>
        <div data-testid="step-conversation" className="flex min-h-0 flex-1 flex-col">
          {renderSessionTranscript(sessionTarget)}
        </div>
        {running && run?.runId && canControlRun(run, sessionId, canInteract) ? (
          <SteerBar
            key={JSON.stringify([sessionTarget, run.runId])}
            onSteer={async (message) => {
              const result = await guidance(() => send(message, run.runId!), t);
              return result.status === 'delivered'
                ? {}
                : {
                    error:
                      result.status === 'conflict'
                        ? result.error
                        : t(
                            'workflow.ui.deliveryUnconfirmed',
                            'Delivery unconfirmed. Check the step before sending again.',
                          ),
                  };
            }}
          />
        ) : null}
        {footer}
      </div>
    );
  }
  return (
    <StepTerminal sessionId={sessionId} canInteract={canInteract} target={target} run={run} openSession={openSession} />
  );
}

const SCROLL_PIN_THRESHOLD_PX = 24;

export interface StepTerminalViewProps {
  run: WorkflowRunView | undefined;
  target: StepTabTarget;
  lines: readonly string[];
  capabilities?: WorkflowTerminalCapabilitiesView;
  ended?: boolean;
  closed?: string;
  held?: boolean;
  notice?: string;
  pinned?: boolean;
  onScrollPinnedChange?: (pinned: boolean) => void;
  onRetry?: () => void;
  onArm?: () => void;
  onDisarm?: () => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  onOpenSession?: () => void;
  onSteer?: (message: string) => Promise<{ error?: string }>;
  screenRef?: RefObject<HTMLDivElement | null>;
}

function CopyScreenButton({ text }: { text: string }) {
  const t = useT();
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copy = (): void => {
    if (navigator.clipboard?.writeText === undefined) {
      setStatus('failed');
      return;
    }
    void navigator.clipboard.writeText(text).then(
      () => {
        setStatus('copied');
        setTimeout(() => setStatus('idle'), 1500);
      },
      () => {
        setStatus('failed');
        setTimeout(() => setStatus('idle'), 2000);
      },
    );
  };
  const label =
    status === 'copied'
      ? t('workflow.ui.copied', 'Copied')
      : status === 'failed'
        ? t('workflow.ui.copyFailed', 'Copy failed')
        : t('workflow.ui.copyOutput', 'Copy output');
  return (
    <Button variant="ghost" size="xs" data-testid="step-terminal-copy" aria-label={label} title={label} onClick={copy}>
      {status === 'copied' ? <CheckIcon className="size-3.5 text-po-green" /> : <CopyIcon className="size-3.5" />}
    </Button>
  );
}

/** Presentational step terminal shell shared by live streams and Storybook stories. */
export function StepTerminalView({
  run,
  target,
  lines,
  capabilities,
  ended = false,
  closed,
  held = false,
  notice,
  pinned = true,
  onScrollPinnedChange,
  onRetry,
  onArm,
  onDisarm,
  onKeyDown,
  onOpenSession,
  onSteer,
  screenRef,
}: StepTerminalViewProps) {
  const t = useT();
  const writable = capabilities?.writable === true && !ended && closed === undefined;
  const dead = ended || closed !== undefined;
  const localScreenRef = useRef<HTMLDivElement>(null);
  const activeScreenRef = screenRef ?? localScreenRef;

  const jumpToLatest = (): void => {
    const node = activeScreenRef.current;
    if (node !== null) node.scrollTo({ top: node.scrollHeight });
    onScrollPinnedChange?.(true);
  };

  return (
    <div data-testid="step-terminal-panel" className="flex min-h-0 flex-1 flex-col px-[26px] py-[18px]">
      <StepHeader run={run} target={target}>
        {lines.length > 0 ? <CopyScreenButton text={lines.join('\n')} /> : null}
        {onOpenSession === undefined ? null : (
          <Button variant="outline" size="xs" data-testid="step-open-session" onClick={onOpenSession}>
            {t('workflow.ui.openSession', 'Open session')}
          </Button>
        )}
        <Badge
          size="xs"
          tone={held ? 'blue' : 'neutral'}
          data-testid="step-terminal-control"
          className={held ? 'border-po-blue/60 bg-po-tint-blue text-po-hi' : ''}
        >
          {held
            ? t('workflow.extra.lower.keyboardYours', 'keyboard yours')
            : t('workflow.extra.lower.watching', 'watching')}
        </Badge>
        {writable ? (
          <Button
            variant={held ? 'outline' : 'primary'}
            size="xs"
            data-testid="step-terminal-arm"
            onClick={() => (held ? onDisarm?.() : onArm?.())}
          >
            {held
              ? t('workflow.extra.lower.releaseKeyboard', 'release keyboard')
              : t('workflow.extra.lower.takeControl', 'take control')}
          </Button>
        ) : null}
      </StepHeader>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={activeScreenRef}
          data-testid="step-terminal-screen"
          role="textbox"
          aria-label={t('workflow.ui.workflowTerminal', 'Workflow terminal')}
          aria-multiline="true"
          aria-readonly={!held}
          tabIndex={0}
          onKeyDown={onKeyDown}
          onScroll={(event) => {
            const node = event.currentTarget;
            const atBottom = node.scrollHeight - node.scrollTop - node.clientHeight <= SCROLL_PIN_THRESHOLD_PX;
            onScrollPinnedChange?.(atBottom);
          }}
          className={`min-h-0 flex-1 overflow-y-auto rounded-md border bg-po-deep px-4 py-3 font-mono text-sm leading-tight text-po-text outline-none ${
            held ? 'border-po-blue/60' : 'border-po-border'
          }`}
        >
          {lines.length === 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              <span data-testid="step-terminal-waiting" className={`text-sm ${closed ? 'text-po-red' : 'text-po-dim'}`}>
                {closed ??
                  (capabilities?.readable === false
                    ? (capabilities.reason ?? t('workflow.ui.noTerminalToRead', 'This run has no terminal to read.'))
                    : t('workflow.extra.lower.waitingForTheRunToPaint.progress', 'waiting for the run to paint…'))}
              </span>
              {closed !== undefined && onRetry !== undefined ? (
                <Button variant="outline" size="xs" data-testid="step-terminal-retry" onClick={onRetry}>
                  {t('workflow.ui.retry', 'Retry')}
                </Button>
              ) : null}
            </div>
          ) : (
            lines.map((line, index) => <ScreenLine key={index} line={line} />)
          )}
          {held && !ended ? <StreamCursor className="mt-0.5 h-[12px] w-1.5" /> : null}
        </div>
        {!pinned && lines.length > 0 ? (
          <div className="pointer-events-none absolute right-4 bottom-3">
            <Button
              variant="outline"
              size="xs"
              data-testid="step-terminal-jump-latest"
              onClick={jumpToLatest}
              className="pointer-events-auto bg-po-panel shadow-sm"
            >
              {t('workflow.ui.jumpToLatest', 'Jump to latest')}
            </Button>
          </div>
        ) : null}
      </div>
      {closed !== undefined && lines.length > 0 ? (
        <div
          role="alert"
          data-testid="step-terminal-disconnected"
          className="mt-2 flex items-center gap-2 rounded-md border border-po-edge-red bg-po-tint-red/40 px-3 py-1.5 text-sm text-po-red"
        >
          <span className="min-w-0 flex-1">{closed}</span>
          {onRetry === undefined ? null : (
            <Button variant="outline" size="xs" data-testid="step-terminal-retry" onClick={onRetry}>
              {t('workflow.ui.retry', 'Retry')}
            </Button>
          )}
        </div>
      ) : null}
      {onSteer !== undefined && !dead ? <SteerBar onSteer={onSteer} /> : null}
      <div className="flex flex-wrap items-center gap-3 pt-2.5">
        {dead ? null : (
          <span data-testid="step-terminal-hint" className="text-sm text-po-dim">
            {held
              ? t(
                  'workflow.extra.lower.keysGoToTheRunCtrlCAndCtrlDPassThroughEscReleasesTheKeyboard',
                  'keys go to the run · ctrl-c and ctrl-d pass through · esc releases the keyboard',
                )
              : capabilities?.writable === false
                ? (capabilities.reason ?? t('workflow.ui.cannotTypeIntoRun', 'this run cannot be typed into'))
                : t(
                    'workflow.extra.lower.readOnlyUntilYouTakeControlTheRunKeepsGoingEitherWay',
                    'read-only until you take control · the run keeps going either way',
                  )}
          </span>
        )}
        <span className="min-w-0 flex-1" />
        {ended ? (
          <span data-testid="step-terminal-ended" className="text-sm text-po-dim">
            {t(
              'workflow.ui.theRunHasSettledThisIsItsLastScreen.lowercase',
              'the run has settled; this is its last screen',
            )}
          </span>
        ) : null}
        {notice === undefined ? null : (
          <span data-testid="step-terminal-notice" className="text-sm text-po-yellow">
            {notice}
          </span>
        )}
      </div>
    </div>
  );
}

/**
 * One run's terminal, under a header naming the step the reader opened it from.
 *
 * A run has one terminal, shared by its steps in sequence, so this is the run's
 * screen and the header says which step is on it. Watching is free; typing
 * takes the keyboard first, because the pane belongs to whoever is answering
 * whatever the nested agent asked.
 */
function StepTerminal({
  sessionId,
  canInteract,
  target,
  run,
  openSession,
}: {
  sessionId: string | null;
  canInteract?: boolean;
  target: StepTabTarget;
  run: WorkflowRunView | undefined;
  openSession?: (sessionId: string) => void;
}) {
  const [lines, setLines] = useState<string[]>([]);
  const [capabilities, setCapabilities] = useState<WorkflowTerminalCapabilitiesView>();
  const [ended, setEnded] = useState(false);
  const [closed, setClosed] = useState<string>();
  const [streamNonce, setStreamNonce] = useState(0);
  const [pinned, setPinned] = useState(true);
  const [token, setToken] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const screenRef = useRef<HTMLDivElement>(null);
  // The step's own pane, so each step of a parallel group has its own screen and keyboard.
  const pane = stepPaneId(run, target);
  const sessionRef = stepSessionRef(run, target);
  // The run the panel shows right now, cleared on unmount. A keyboard grant that comes back for
  // any other run is released at once instead of being held for a panel that moved on.
  const targetKey = `${sessionId ?? ''}\0${target.workspace}\0${target.runKey}\0${pane ?? ''}`;
  const currentTarget = useRef<string | undefined>(targetKey);
  useEffect(() => {
    currentTarget.current = targetKey;
    return () => {
      currentTarget.current = undefined;
    };
  }, [targetKey]);

  useEffect(() => {
    // A new run's screen has not ended yet; the subscription below is the external system.
    // oxlint-disable-next-line react/set-state-in-effect
    setEnded(false);
    // oxlint-disable-next-line react/set-state-in-effect
    setClosed(undefined);
    return followScreen(
      target.workspace,
      target.runKey,
      (event) => {
        setLines(event.lines);
        setCapabilities(event.capabilities);
        if (event.ended === true) setEnded(true);
      },
      sessionId,
      pane,
      setClosed,
    );
  }, [sessionId, target.workspace, target.runKey, pane, streamNonce]);

  // The keyboard is a lease on the hub, so a tab that goes away must hand it
  // back rather than leaving the next reader locked out until it expires.
  useEffect(() => {
    if (token === undefined) return;
    return () => {
      // Best-effort cleanup on unmount; the hub control lease expires automatically if the release fails.
      void releaseControl(target.workspace, target.runKey, token, sessionId, pane).catch(() => false);
    };
  }, [sessionId, token, target.workspace, target.runKey, pane]);

  useEffect(() => {
    if (pinned) screenRef.current?.scrollTo({ top: screenRef.current.scrollHeight });
  }, [lines, pinned]);

  const arm = useCallback(async () => {
    const requested = targetKey;
    const result = await takeControl(target.workspace, target.runKey, undefined, sessionId, pane);
    if (currentTarget.current !== requested) {
      if (result.held && result.token !== undefined)
        void releaseControl(target.workspace, target.runKey, result.token, sessionId, pane);
      return;
    }
    if (result.held && result.token !== undefined) {
      setToken(result.token);
      setNotice(undefined);
      screenRef.current?.focus();
      return;
    }
    setNotice(result.reason ?? 'The keyboard is not available for this run.');
  }, [sessionId, target.workspace, target.runKey, targetKey, pane]);

  // Dropping the token is the release: the lease effect's cleanup hands it back exactly once.
  const disarm = useCallback(() => {
    setToken(undefined);
  }, []);

  const retry = useCallback(() => {
    setClosed(undefined);
    setStreamNonce((n) => n + 1);
  }, []);

  const typeKeys = useMemo(
    () =>
      token === undefined
        ? undefined
        : createKeySender(async (data) => {
            const { error } = await sendKeys(target.workspace, target.runKey, token, data, sessionId, pane);
            if (error === undefined) return true;
            setNotice(error);
            setToken(undefined);
            return false;
          }),
    [token, target.workspace, target.runKey, sessionId, pane],
  );
  const type = (data: string): void => typeKeys?.(data);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (token === undefined) return;
    if (event.key === 'Escape' && !event.ctrlKey) {
      event.preventDefault();
      disarm();
      return;
    }
    const control = CONTROL_KEYS[event.key];
    if (control !== undefined) {
      event.preventDefault();
      type(control);
      return;
    }
    if (event.ctrlKey && event.key.length === 1) {
      event.preventDefault();
      const letter = event.key.toUpperCase().charCodeAt(0);
      type(event.key === 'c' ? CTRL_C : event.key === 'd' ? CTRL_D : String.fromCharCode(letter - CTRL_A_CODE));
      return;
    }
    if (event.key.length === 1 && !event.metaKey && !event.altKey) {
      event.preventDefault();
      type(event.key);
    }
  };

  const canSteer =
    run !== undefined &&
    canControlRun(run, sessionId, canInteract) &&
    run.stage === 'running' &&
    !ended &&
    sessionRef !== undefined &&
    targetStep(run, target)?.status === 'running';

  return (
    <StepTerminalView
      run={run}
      target={target}
      lines={lines}
      capabilities={capabilities}
      ended={ended}
      closed={closed}
      held={token !== undefined}
      notice={notice}
      pinned={pinned}
      onScrollPinnedChange={setPinned}
      onRetry={retry}
      onArm={() => void arm()}
      onDisarm={disarm}
      onKeyDown={onKeyDown}
      onOpenSession={
        sessionRef !== undefined && openSession !== undefined ? () => openSession(sessionRef.id) : undefined
      }
      onSteer={
        canSteer && run !== undefined
          ? (message) =>
              steerStep(target.workspace, target.runKey, message, sessionId, sessionRef.id, {
                expectedRunId: run.runId,
              }).then((result) => ('error' in result ? { error: result.error } : {}))
          : undefined
      }
      screenRef={screenRef}
    />
  );
}
