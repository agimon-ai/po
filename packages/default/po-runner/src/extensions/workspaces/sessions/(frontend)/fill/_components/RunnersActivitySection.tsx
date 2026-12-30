import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  ArrowRightIcon,
  Badge,
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  Dot,
  TerminalIcon,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import type { RunnerRunView } from '../../../../../../types/webRunners';
import { runnerLogTab, RunnerUptime } from '../../_components/RunnerLogPanel';
import { runnerShellTab } from '../../_components/RunnerShellPanel';
import { runnersTab } from '../../_components/RunnersPanel';
import { RunnerStopButton } from '../../_components/RunnerStopButton';
import { useRunnerTail } from '../../_components/runnerTail';
import { opensTerminal, runnerBadge } from '../../_lib/format';
import {
  dismissActivityFailures,
  eligibleUndoIds,
  requestPanelFocusFailed,
  requestRunnerStop,
  runnerActivityGroups,
  runnerActivitySource,
  runners,
  undoActivityDismiss,
} from '../../_lib/runnersStore';

const MAX_ACTIVITY_FAILURES = 5;

/**
 * The runners group's body in the activity dock: what this session has up
 * right now.
 *
 * Running commands stay visible as primary rows, while recent failures collapse
 * into one expandable disclosure so crashes stay discoverable without drowning
 * active work. Inline Undo stays visible outside the empty branch until the
 * dismissed failures age out or are restored.
 */
export function RunnersActivitySection({
  sessionId,
  canInteract: rawCanInteract,
  sendSessionFrame,
  openTransientTab,
}: WebPluginSlotProps) {
  const t = useT();
  const canInteract = rawCanInteract === true;
  const session = useStore(runners.store, (state) => runners.select(state, sessionId));
  const [failuresExpanded, setFailuresExpanded] = useState(false);
  const undoButtonRef = useRef<HTMLButtonElement>(null);
  const focusUndoPendingRef = useRef(false);

  const activitySnapshot = () => {
    const now = Date.now();
    const { running, failed } = runnerActivityGroups(session, now);
    const undo = eligibleUndoIds(session, now);
    return `${running.length}:${failed.length}:${undo.length}`;
  };
  useSyncExternalStore(runnerActivitySource.subscribe, activitySnapshot, activitySnapshot);

  const { running, failed } = runnerActivityGroups(session);
  const queued = session.queuedSequences ?? [];
  const undoIds = canInteract ? eligibleUndoIds(session) : [];
  const scriptsPresent = session.scriptsPresent === true || session.scriptsActive === true;

  useEffect(() => {
    if (!focusUndoPendingRef.current) return;
    if (undoIds.length > 0) {
      focusUndoPendingRef.current = false;
      undoButtonRef.current?.focus();
    }
  }, [undoIds.length]);

  const handleDismiss = (ids: readonly string[], collapse = false) => {
    if (sessionId === null || !canInteract || ids.length === 0) return;
    focusUndoPendingRef.current = true;
    dismissActivityFailures(sessionId, ids);
    if (collapse) setFailuresExpanded(false);
  };

  if (running.length === 0 && queued.length === 0 && failed.length === 0 && undoIds.length === 0) {
    if (scriptsPresent) return null;
    if (sessionId === null) {
      return (
        <p data-testid="activity-summary-runners" className="text-sm text-po-dim">
          {t('runner.ui.openSessionHint', 'Open a session to start a runner.')}
        </p>
      );
    }
    if (!canInteract) {
      return (
        <p data-testid="activity-summary-runners" className="text-sm text-po-dim">
          {t('runner.ui.noActiveRunners', 'No active runners')}
        </p>
      );
    }
    return (
      <Button
        variant="link"
        size="sm"
        data-testid="activity-runner-launch"
        className="h-auto gap-1 px-0 text-po-green"
        onClick={() => openTransientTab(runnersTab())}
      >
        {t('runner.ui.launchARunnerLabel', 'Launch a runner')}
        <ArrowRightIcon aria-hidden className="size-3.5" />
      </Button>
    );
  }

  const shownFailed = failed.slice(0, MAX_ACTIVITY_FAILURES);
  const overflowCount = Math.max(0, failed.length - shownFailed.length);
  const undoLabel =
    undoIds.length === 1
      ? t('runner.ui.dismissedOneFailed', 'Dismissed 1 failed run')
      : t('runner.ui.dismissedManyFailed', 'Dismissed {count} failed runs', { count: undoIds.length });

  return (
    <div data-testid="activity-runner-runs" className="flex flex-col gap-0.5">
      {running.map((run: RunnerRunView) => (
        <RunnerRow
          key={run.id}
          run={run}
          canInteract={canInteract}
          stopRequested={session.stopRequested.includes(run.id)}
          stopFailed={session.stopFailure?.runId === run.id}
          sessionId={sessionId}
          sendSessionFrame={sendSessionFrame}
          openTransientTab={openTransientTab}
        />
      ))}
      {queued.map(({ id, name }) => (
        <div
          key={id}
          data-testid={`activity-runner-queued-${id}`}
          className="flex min-w-0 items-center gap-1.5 px-1 py-1"
        >
          <Dot tone="muted" />
          <span title={name} className="min-w-0 flex-1 truncate text-base font-semibold text-po-hi">
            {name}
          </span>
          <span className="shrink-0 text-sm text-po-dim">{t('runner.ui.queued', 'Queued')}</span>
        </div>
      ))}
      {failed.length > 0 ? (
        <div
          data-testid="activity-failed-group"
          className={running.length || queued.length ? 'mt-1 border-t border-po-border-soft pt-1' : 'flex flex-col'}
        >
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={failuresExpanded}
            data-testid="activity-failed-toggle"
            onClick={() => setFailuresExpanded((open) => !open)}
            className="h-auto w-full justify-start gap-1.5 rounded-md px-1 py-1 hover:bg-po-panel"
          >
            {failuresExpanded ? (
              <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-po-dim" />
            ) : (
              <ChevronRightIcon aria-hidden className="size-3.5 shrink-0 text-po-dim" />
            )}
            <Dot tone="red" size="xs" />
            <span className="min-w-0 flex-1 truncate text-left text-sm font-medium text-po-hi">
              {t('runner.ui.failedRunsGroup', 'Failed runs')}
            </span>
            <Badge tone="red" size="xs">
              {failed.length}
            </Badge>
          </Button>
          {failuresExpanded ? (
            <div data-testid="activity-failed-list" className="mt-0.5 flex flex-col gap-0.5">
              {shownFailed.map((run: RunnerRunView) => (
                <RunnerRow
                  key={run.id}
                  run={run}
                  canInteract={canInteract}
                  stopRequested={false}
                  stopFailed={false}
                  onDismiss={() => handleDismiss([run.id], failed.length === 1)}
                  sessionId={sessionId}
                  sendSessionFrame={sendSessionFrame}
                  openTransientTab={openTransientTab}
                />
              ))}
              {overflowCount > 0 || (sessionId !== null && canInteract) ? (
                <div className="flex items-center justify-between gap-2 px-1 pt-1">
                  {overflowCount > 0 ? (
                    <Button
                      variant="link"
                      size="xs"
                      data-testid="activity-failed-more"
                      className="h-auto gap-1 px-0 text-xs text-po-hi"
                      onClick={() => {
                        if (sessionId !== null) requestPanelFocusFailed(sessionId);
                        openTransientTab(runnersTab());
                      }}
                    >
                      {t('runner.ui.moreInRunners', '{count} more in Runners', { count: overflowCount })}
                      <ArrowRightIcon aria-hidden className="size-3" />
                    </Button>
                  ) : (
                    <span />
                  )}
                  {sessionId !== null && canInteract ? (
                    <Button
                      variant="ghost"
                      size="xs"
                      data-testid="activity-failed-dismiss-all"
                      className="h-auto px-1.5 py-0.5 text-xs text-po-dim"
                      onClick={() =>
                        handleDismiss(
                          failed.map((entry) => entry.id),
                          true,
                        )
                      }
                    >
                      {t('runner.ui.dismissAllFailures', 'Dismiss all {count}', { count: failed.length })}
                    </Button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {undoIds.length > 0 && sessionId !== null && canInteract ? (
        <output
          aria-live="polite"
          data-testid="activity-failed-undo"
          className="mt-1 flex items-center justify-between gap-2 rounded-md border border-po-border-soft bg-po-bg/50 px-2 py-1"
        >
          <span className="min-w-0 truncate text-xs text-po-dim">{undoLabel}</span>
          <Button
            ref={undoButtonRef}
            variant="ghost"
            size="xs"
            data-testid="activity-failed-undo-button"
            onClick={() => undoActivityDismiss(sessionId)}
            className="h-auto shrink-0 px-1.5 py-0.5 text-xs font-medium text-po-hi"
          >
            {t('runner.ui.undoLabel', 'Undo')}
          </Button>
        </output>
      ) : null}
    </div>
  );
}

/**
 * One runner row in the activity dock: its name, how long it has been up, a
 * sibling Stop or Dismiss control, and one line of what it is doing.
 */
function RunnerRow({
  run,
  canInteract,
  stopRequested,
  stopFailed,
  onDismiss,
  sessionId,
  sendSessionFrame,
  openTransientTab,
}: {
  run: RunnerRunView;
  canInteract: boolean;
  stopRequested: boolean;
  stopFailed: boolean;
  onDismiss?: () => void;
} & Pick<WebPluginSlotProps, 'sessionId' | 'sendSessionFrame' | 'openTransientTab'>) {
  const t = useT();
  const tail = useRunnerTail(sessionId, run.id, run.state === 'running');
  const terminal = opensTerminal(run) && canInteract;
  const running = run.state === 'running';
  const badge = runnerBadge(run, t);
  return (
    <div className="flex min-w-0 items-start gap-1 rounded-md hover:bg-po-panel">
      <Button
        variant="ghost"
        size="card"
        data-testid={`activity-runner-${run.id}`}
        data-runner-tone={running ? 'running' : 'error'}
        title={
          terminal
            ? t('runner.ui.openThisRunnersTerminal', "open this runner's terminal")
            : t('runner.ui.openThisRunnersLog', "open this runner's log")
        }
        onClick={() => {
          if (sessionId === null) return;
          openTransientTab(terminal ? runnerShellTab(run) : runnerLogTab(run));
        }}
        className="min-w-0 flex-1 gap-0.5 rounded-md px-1 py-1 hover:bg-transparent"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {running ? <Dot tone="yellow" pulse /> : <Dot tone="red" />}
          <span className="min-w-0 flex-1 truncate text-left text-base font-semibold text-po-hi">{run.name}</span>
          {running ? null : <span className="shrink-0 text-sm text-po-red">{badge.label}</span>}
          {stopRequested ? null : <RunnerUptime run={run} />}
          {run.interactive ? (
            <TerminalIcon
              aria-label={t('runner.ui.interactiveTerminalLabel', 'Interactive terminal')}
              className="size-3.5 shrink-0 text-po-dim"
            />
          ) : null}
        </span>
        {/* What it is doing, falling back to what it was asked to do until the
            first line of output arrives. */}
        <span
          data-testid={`activity-runner-detail-${run.id}`}
          data-detail={tail === undefined ? 'command' : 'tail'}
          className="truncate pl-3 text-left text-sm text-po-dim"
        >
          {tail ?? run.command}
        </span>
      </Button>
      {sessionId !== null && running && canInteract ? (
        <RunnerStopButton
          name={run.name}
          stopping={stopRequested}
          failed={stopFailed}
          onStop={() => requestRunnerStop(sendSessionFrame, sessionId, run.id)}
          size="xs"
          data-testid={`activity-runner-stop-${run.id}`}
          className="mt-1 shrink-0"
        />
      ) : null}
      {sessionId !== null && !running && canInteract && onDismiss !== undefined ? (
        <Button
          variant="ghost"
          size="icon"
          data-testid={`activity-runner-dismiss-${run.id}`}
          aria-label={t('runner.ui.dismissRunnerLabel', 'Dismiss {name}', { name: run.name })}
          title={t('runner.ui.dismissLabel', 'Dismiss')}
          onClick={onDismiss}
          className="mt-1 size-6 shrink-0"
        >
          <CloseIcon className="size-3.5" />
        </Button>
      ) : null}
    </div>
  );
}
