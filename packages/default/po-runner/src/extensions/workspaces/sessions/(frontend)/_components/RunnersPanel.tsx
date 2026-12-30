import { useT, t as translate } from '@agimon-ai/po-core/web';
import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  cn,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Dot,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  LoadingState,
  PlusIcon,
  TerminalIcon,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useRef, useState } from 'react';

import type { RunnerRunView } from '../../../../../types/webRunners';
import { opensTerminal, RUNNER_DOT_TONE, runnerBadge, runnerPicks } from '../_lib/format';
import { runnerRunRequest } from '../_lib/launchLine';
import {
  consumePanelFocusFailed,
  dismissRunnerFailure,
  requestRunnerStart,
  requestRunnerStopAll,
  restoreDismissedRunners,
  runners,
  selectPanelRunner,
} from '../_lib/runnersStore';
import { RunnerCommandBar } from './RunnerCommandBar';
import { RunnerLogPanel } from './RunnerLogPanel';
import { RunnerShellPanel } from './RunnerShellPanel';

const LAUNCH_TIMEOUT_MS = 30_000;
const RUNNERS_TAB_ID = 'runner-runs';

/** The temporary tab the dock's runners group opens from its own name. */
export function runnersTab(): TransientTab {
  return { id: RUNNERS_TAB_ID, label: translate('runner.ui.runnersTab', 'runners'), panel: RunnersPanel };
}

/**
 * Everything this session has up, and the one place to start another.
 *
 * A runner is a shell: the bar takes a command and runs it on its own
 * terminal, or opens a plain shell when nothing was typed. The selected
 * runner is shown in place, as its terminal when it has one and as its log
 * when it does not (a command the agent backgrounded has no pane).
 *
 * Keep the feed's recently finished runners available here too: a UI-launched
 * command has no originating tool message from which to reopen its log.
 */
export function RunnersPanel(props: WebPluginSlotProps) {
  const t = useT();
  const { sessionId, sendSessionFrame } = props;
  const canInteract = props.canInteract === true;
  const session = useStore(runners.store, (state) => runners.select(state, sessionId));
  const running = session.runs.filter((run) => run.state === 'running');
  const [command, setCommand] = useState('');
  const [cwd, setCwd] = useState('');
  const [localSelectedId, setLocalSelectedId] = useState<string | undefined>(undefined);
  const [showAllFinished, setShowAllFinished] = useState(false);
  const [failedExpanded, setFailedExpanded] = useState(false);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  /** The terminal runner whose log is being searched instead of shown live. */
  const [searchingId, setSearchingId] = useState<string | undefined>(undefined);
  const launchBaseline = useRef<ReadonlySet<string> | null>(null);
  /** What the pending launch ran, put back if the start fails. */
  const launchedCommand = useRef('');
  const launchTimeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const failedToggleRef = useRef<HTMLButtonElement>(null);
  /** Mirrors `launchBaseline` for the bar: Run waits while a launch is on its way. */
  const [pending, setPending] = useState(false);
  /** The bar folds behind New runner once something is running, unless asked for. */
  const [launcherOpen, setLauncherOpen] = useState(false);
  const [confirmStopAll, setConfirmStopAll] = useState(false);
  /** Running runners a Stop has not already been asked of. */
  const stoppable = running.filter((run) => !session.stopRequested.includes(run.id));

  const selectedId = sessionId !== null ? session.selectedRunId : localSelectedId;
  const setSelectedId = (runId: string | undefined): void => {
    if (sessionId !== null) selectPanelRunner(sessionId, runId);
    else setLocalSelectedId(runId);
  };

  // Dismissed finished runs leave this list too; their records and logs stay.
  const listed = session.runs.filter((run) => run.state === 'running' || !session.dismissed?.includes(run.id));
  const {
    picks,
    running: runningPicks,
    failed: failedPicks,
    recentFinished,
    selected,
    folded,
  } = runnerPicks(listed, selectedId, showAllFinished);
  const selectedIsFailed = selected !== undefined && failedPicks.some((run) => run.id === selected.id);
  const showFailedGroup = failedExpanded || selectedIsFailed;
  const dismissedCount = session.dismissed?.length ?? 0;
  const scriptsPresent = session.scriptsPresent === true || session.scriptsActive === true;

  const [handledFocusNonce, setHandledFocusNonce] = useState<number | undefined>(undefined);
  const focusNonce = session.panelFocusFailedNonce;
  if (focusNonce !== undefined && focusNonce !== handledFocusNonce) {
    setHandledFocusNonce(focusNonce);
    setFailedExpanded(true);
  }
  useEffect(() => {
    if (sessionId === null || focusNonce === undefined) return;
    let cancelled = false;
    const toggle = failedToggleRef.current;
    if (toggle !== null && toggle.offsetParent !== null) {
      toggle.focus();
    } else if (failedPicks.length > 0) {
      queueMicrotask(() => {
        if (!cancelled) setSwitcherOpen(true);
      });
    }
    consumePanelFocusFailed(sessionId, focusNonce);
    return () => {
      cancelled = true;
    };
  }, [sessionId, focusNonce, failedPicks.length]);

  const settle = (): void => {
    launchBaseline.current = null;
    clearTimeout(launchTimeout.current);
    setPending(false);
  };

  const launch = (): void => {
    // The ref, not the state: a second Enter can land before the re-render, and
    // with the input already cleared it would open a stray login shell.
    if (sessionId === null || !canInteract || launchBaseline.current !== null) return;
    launchBaseline.current = new Set(session.runs.map((run) => run.id));
    setPending(true);
    clearTimeout(launchTimeout.current);
    launchTimeout.current = setTimeout(settle, LAUNCH_TIMEOUT_MS);
    requestRunnerStart(sendSessionFrame, sessionId, runnerRunRequest(command, cwd));
    launchedCommand.current = command;
    setCommand('');
  };

  // ponytail: the first runner to appear after a launch is taken to be it. One
  // the agent starts in the same moment could be picked instead; matching on a
  // request id would need the start line to carry one.
  useEffect(() => {
    const baseline = launchBaseline.current;
    if (baseline === null) return;
    const started = session.runs.find((run) => !baseline.has(run.id));
    if (!started) return;
    settle();
    setLauncherOpen(false);
    if (sessionId !== null) selectPanelRunner(sessionId, started.id);
    else setLocalSelectedId(started.id);
  }, [session.runs, sessionId]);

  // A start that did not happen hands the command back beside its problem.
  const failureId = session.startFailure?.id;
  useEffect(() => {
    if (failureId === undefined || launchBaseline.current === null) return;
    settle();
    setCommand(launchedCommand.current);
  }, [failureId]);

  useEffect(() => () => clearTimeout(launchTimeout.current), []);

  const stopAll = (): void => {
    setConfirmStopAll(false);
    if (sessionId === null || !canInteract) return;
    requestRunnerStopAll(
      sendSessionFrame,
      sessionId,
      stoppable.map((run) => run.id),
    );
  };

  const showLauncher =
    canInteract && (picks.length === 0 || launcherOpen || pending || session.startFailure !== undefined);
  const pick = (run: RunnerRunView) => {
    const badge = runnerBadge(run, t);
    return {
      badge,
      title: t('runner.ui.pickTitle', '{state}: {command}', { state: badge.label, command: run.command }),
    };
  };
  const runRow = (run: RunnerRunView) => {
    const { badge, title } = pick(run);
    return (
      <div key={run.id} className="flex min-w-0 items-center gap-0.5">
        <Button
          variant={run === selected ? 'subtle' : 'ghost'}
          size="sm"
          data-testid={`runners-panel-pick-${run.id}`}
          aria-pressed={run === selected}
          title={title}
          onClick={() => setSelectedId(run.id)}
          className={cn('min-w-0 flex-1 justify-start gap-2', run === selected && 'text-po-hi')}
        >
          <Dot tone={RUNNER_DOT_TONE[badge.tone]} pulse={badge.tone === 'running'} />
          <span className="min-w-0 flex-1 truncate text-left">{run.name}</span>
          {run.interactive ? (
            <TerminalIcon
              aria-label={t('runner.ui.interactiveTerminal', 'Interactive terminal')}
              className="size-3.5 text-po-dim"
            />
          ) : null}
          <span className={cn('text-sm', badge.tone === 'error' ? 'text-po-red' : 'text-po-dim')}>{badge.label}</span>
        </Button>
        {sessionId !== null && canInteract && run.state !== 'running' ? (
          <Button
            variant="ghost"
            size="icon"
            data-testid={`runners-panel-dismiss-${run.id}`}
            aria-label={t('runner.ui.dismissRunnerLabel', 'Dismiss {name}', { name: run.name })}
            title={t('runner.ui.dismissLabel', 'Dismiss')}
            onClick={() => dismissRunnerFailure(sessionId, run.id)}
            className="size-6 shrink-0 text-po-dim"
          >
            <CloseIcon className="size-3.5" />
          </Button>
        ) : null}
      </div>
    );
  };

  const panelSlot = props.renderSlot('runner.panel');
  const hasPanelSlot =
    panelSlot !== null &&
    panelSlot !== undefined &&
    panelSlot !== false &&
    (!Array.isArray(panelSlot) || panelSlot.length > 0);
  const allPicks = runnerPicks(listed, selected?.id, true);

  return (
    <div data-testid="runners-panel" className="@container flex min-h-0 flex-1 flex-col">
      <div className="flex h-11 min-w-0 shrink-0 items-center gap-1.5 border-b border-po-border-soft px-3 @lg:gap-2.5 @lg:px-6">
        <span className="shrink-0 text-lg font-semibold text-po-hi">{t('runner.ui.runnersLabel', 'Runners')}</span>
        {session.loaded === true ? (
          <span data-testid="runners-panel-count" className="min-w-0 truncate text-sm text-po-dim">
            {running.length === 0
              ? t('runner.ui.nothingRunningLabel', 'Nothing running')
              : t('runner.ui.runningCount', '{count} running', { count: running.length })}
          </span>
        ) : null}
        <span className="flex-1" />
        {sessionId !== null && canInteract && stoppable.length > 1 ? (
          <Button
            variant="ghost"
            size="sm"
            data-testid="runners-panel-stop-all"
            aria-label={t('runner.ui.stopAllShellRunners', 'Stop all {count} shell runners', {
              count: stoppable.length,
            })}
            onClick={() => setConfirmStopAll(true)}
            className="shrink-0 px-2 @lg:px-3"
          >
            {t('runner.ui.stopAll', 'Stop all')}
          </Button>
        ) : null}
        {sessionId !== null && canInteract && picks.length > 0 ? (
          <Button
            variant="outline"
            size="sm"
            data-testid="runners-panel-new"
            aria-expanded={showLauncher}
            disabled={pending}
            onClick={() => setLauncherOpen((open) => !open)}
            className="shrink-0 gap-1 px-2 @lg:gap-1.5 @lg:px-3"
          >
            <PlusIcon className="size-3.5" />
            {t('runner.ui.newRunner', 'New runner')}
          </Button>
        ) : null}
      </div>
      <Dialog open={confirmStopAll} onOpenChange={setConfirmStopAll}>
        <DialogContent width="sm" data-testid="runners-panel-stop-all-dialog">
          <DialogHeader className="flex-col items-start">
            <DialogTitle>
              {t('runner.ui.stopAllTitle', 'Stop {count} runners?', { count: stoppable.length })}
            </DialogTitle>
            <DialogDescription>
              {t(
                'runner.ui.stopAllShellDetail',
                'Each shell runner gets a stop request. Background scripts are unaffected, and logs stay available.',
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="px-4 pb-4">
            <Button variant="outline" onClick={() => setConfirmStopAll(false)}>
              {t('runner.ui.cancel', 'Cancel')}
            </Button>
            <Button variant="danger" data-testid="runners-panel-stop-all-confirm" onClick={stopAll}>
              {t('runner.ui.stopAll', 'Stop all')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {sessionId === null || !showLauncher ? null : (
        <RunnerCommandBar
          command={command}
          onCommandChange={setCommand}
          cwd={cwd}
          onCwdChange={setCwd}
          folders={running.map((run) => run.cwd)}
          pending={pending}
          {...(session.sessionDirectory === undefined ? {} : { sessionDirectory: session.sessionDirectory })}
          {...(session.startFailure === undefined ? {} : { problem: session.startFailure.message })}
          {...(session.startFailure?.code === undefined ? {} : { problemCode: session.startFailure.code })}
          onLaunch={launch}
        />
      )}

      {hasPanelSlot ? (
        <div
          data-testid="runners-panel-slot"
          className="empty:hidden max-h-44 shrink-0 overflow-y-auto border-b border-po-border-soft"
        >
          {panelSlot}
        </div>
      ) : null}

      {selected === undefined && sessionId !== null && session.loaded !== true ? (
        <LoadingState
          data-testid="runners-panel-loading"
          className="px-4 py-8"
          label={t('runner.ui.loadingRunnersLabel', 'Loading runners')}
        />
      ) : selected === undefined ? (
        <EmptyState
          data-testid="runners-panel-empty"
          className="px-4 py-8"
          title={
            scriptsPresent || !canInteract
              ? t('runner.ui.noShellRunnersYet', 'No shell runners yet')
              : t('runner.ui.nothingRunningYetLabel', 'Nothing running yet')
          }
          description={
            sessionId === null
              ? t('runner.ui.openSessionHint', 'Open a session to start a runner.')
              : !canInteract
                ? t('runner.ui.viewOnlyEmptyHint', 'Shell runners for this session appear here when started.')
                : t(
                    'runner.ui.launchHint',
                    'Type a command above, like pnpm dev, and it opens here as a live terminal.',
                  )
          }
          {...(dismissedCount > 0 && sessionId !== null
            ? {
                action: {
                  label: t('runner.ui.showHiddenRunners', '{count} hidden · Show', { count: dismissedCount }),
                  onAction: () => restoreDismissedRunners(sessionId),
                },
              }
            : {})}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col @lg:flex-row">
          {/* Wide: a run list rail beside the output (plan D2). */}
          <nav
            data-testid="runners-panel-picker"
            aria-label={t('runner.ui.runnersLabel', 'Runners')}
            className="hidden w-64 shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-po-border-soft p-2 @lg:flex"
          >
            {runningPicks.length > 0 ? (
              <span className="px-2 pt-1 pb-0.5 text-2xs text-po-dim uppercase">
                {t('runner.ui.runningGroup', 'Running')}
              </span>
            ) : null}
            {runningPicks.map(runRow)}
            {failedPicks.length > 0 ? (
              <div className={runningPicks.length > 0 ? 'mt-2 flex flex-col gap-0.5' : 'flex flex-col gap-0.5'}>
                <Button
                  ref={failedToggleRef}
                  variant="ghost"
                  size="sm"
                  data-testid="runners-panel-failed-toggle"
                  aria-expanded={showFailedGroup}
                  onClick={() => setFailedExpanded((open) => !open)}
                  className="justify-start gap-1.5 px-2 text-xs font-medium text-po-hi"
                >
                  {showFailedGroup ? (
                    <ChevronDownIcon aria-hidden className="size-3.5 text-po-dim" />
                  ) : (
                    <ChevronRightIcon aria-hidden className="size-3.5 text-po-dim" />
                  )}
                  <Dot tone="red" size="xs" />
                  <span className="flex-1 text-left">{t('runner.ui.failedGroup', 'Failed')}</span>
                  <Badge tone="red" size="xs">
                    {failedPicks.length}
                  </Badge>
                </Button>
                {showFailedGroup ? failedPicks.map(runRow) : null}
              </div>
            ) : null}
            {recentFinished.length > 0 ? (
              <span className="px-2 pt-3 pb-0.5 text-2xs text-po-dim uppercase">
                {t('runner.ui.finishedGroup', 'Finished')}
              </span>
            ) : null}
            {recentFinished.map(runRow)}
            {folded > 0 ? (
              <Button
                variant="ghost"
                size="sm"
                data-testid="runners-panel-more"
                aria-expanded={showAllFinished}
                onClick={() => setShowAllFinished((open) => !open)}
                className="justify-start text-po-dim"
              >
                {showAllFinished
                  ? t('runner.ui.showFewerFinished', 'Show fewer')
                  : t('runner.ui.showMoreFinished', '{count} more finished', { count: folded })}
              </Button>
            ) : null}
            {dismissedCount > 0 && sessionId !== null ? (
              <Button
                variant="ghost"
                size="sm"
                data-testid="runners-panel-restore-dismissed"
                onClick={() => restoreDismissedRunners(sessionId)}
                className="mt-1 justify-start text-xs text-po-dim"
              >
                {t('runner.ui.showHiddenRunners', '{count} hidden · Show', { count: dismissedCount })}
              </Button>
            ) : null}
          </nav>
          {/* Narrow: the same list folds into one switcher, so the output keeps the height. */}
          <div className="flex shrink-0 items-center gap-1.5 border-b border-po-border-soft px-3 py-2 @lg:hidden">
            <DropdownMenu open={switcherOpen} onOpenChange={setSwitcherOpen}>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  size="md"
                  data-testid="runners-panel-switcher"
                  aria-label={t('runner.ui.switchRunner', 'Switch runner')}
                  className="min-w-0 flex-1 justify-start gap-2"
                >
                  <Dot tone={RUNNER_DOT_TONE[runnerBadge(selected, t).tone]} pulse={selected.state === 'running'} />
                  <span className="min-w-0 flex-1 truncate text-left text-po-hi">{selected.name}</span>
                  <span className="text-sm text-po-dim">{runnerBadge(selected, t).label}</span>
                  <ChevronDownIcon className="size-3.5" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-[min(340px,90vw)]">
                {allPicks.running.length > 0 ? (
                  <>
                    <DropdownMenuLabel>{t('runner.ui.runningGroup', 'Running')}</DropdownMenuLabel>
                    {allPicks.running.map((run) => {
                      const { badge, title } = pick(run);
                      return (
                        <DropdownMenuItem
                          key={run.id}
                          title={title}
                          onSelect={() => setSelectedId(run.id)}
                          className="gap-2"
                        >
                          <Dot tone={RUNNER_DOT_TONE[badge.tone]} pulse />
                          <span className="min-w-0 flex-1 truncate">{run.name}</span>
                          <span className="text-sm text-po-dim">{badge.label}</span>
                        </DropdownMenuItem>
                      );
                    })}
                  </>
                ) : null}
                {allPicks.failed.length > 0 ? (
                  <>
                    {allPicks.running.length > 0 ? <DropdownMenuSeparator /> : null}
                    <DropdownMenuLabel>{t('runner.ui.failedGroup', 'Failed')}</DropdownMenuLabel>
                    {allPicks.failed.map((run) => {
                      const { badge, title } = pick(run);
                      return (
                        <DropdownMenuItem
                          key={run.id}
                          title={title}
                          onSelect={() => setSelectedId(run.id)}
                          className="gap-2"
                        >
                          <Dot tone="red" />
                          <span className="min-w-0 flex-1 truncate">{run.name}</span>
                          <span className="text-sm text-po-red">{badge.label}</span>
                        </DropdownMenuItem>
                      );
                    })}
                  </>
                ) : null}
                {allPicks.finished.length > 0 ? (
                  <>
                    {allPicks.running.length > 0 || allPicks.failed.length > 0 ? <DropdownMenuSeparator /> : null}
                    <DropdownMenuLabel>{t('runner.ui.finishedGroup', 'Finished')}</DropdownMenuLabel>
                    {allPicks.finished.map((run) => {
                      const { badge, title } = pick(run);
                      return (
                        <DropdownMenuItem
                          key={run.id}
                          title={title}
                          onSelect={() => setSelectedId(run.id)}
                          className="gap-2"
                        >
                          <Dot tone={RUNNER_DOT_TONE[badge.tone]} />
                          <span className="min-w-0 flex-1 truncate">{run.name}</span>
                          <span className="text-sm text-po-dim">{badge.label}</span>
                        </DropdownMenuItem>
                      );
                    })}
                  </>
                ) : null}
                {dismissedCount > 0 && sessionId !== null ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      data-testid="runners-panel-switcher-restore"
                      onSelect={() => restoreDismissedRunners(sessionId)}
                    >
                      {t('runner.ui.showHiddenRunners', '{count} hidden · Show', { count: dismissedCount })}
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {opensTerminal(selected) && canInteract && searchingId !== selected.id ? (
              <RunnerShellPanel
                key={selected.id}
                {...props}
                runId={selected.id}
                onSearch={() => setSearchingId(selected.id)}
              />
            ) : (
              <RunnerLogPanel
                key={selected.id}
                {...props}
                runId={selected.id}
                {...(opensTerminal(selected) && canInteract ? { onTerminal: () => setSearchingId(undefined) } : {})}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
