import { useLocale, useT } from '@agimon-ai/po-core/web';
import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  AgentAvatar,
  ArrowRightIcon,
  Badge,
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  KebabIcon,
  LoadingState,
  Panel,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
  STATUS_EDGE,
  StatusBadge,
  UsersIcon,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { type KeyboardEvent as ReactKeyboardEvent, useCallback, useEffect, useRef, useState } from 'react';

import type { SubagentRun } from '../../../../../types/webSubagents';
import { readRuns } from '../_lib/catalog';
import { catalog, closeCatalog, loadCatalog, openCatalog } from '../_lib/catalogStore';
import { canControl } from '../_lib/control';
import { abbreviateCwd, agentDisplay, agentRunLabel, formatTokens } from '../_lib/format';
import { isTerminalRun, formatRunDisplay } from '../_lib/subagentsStore';
import { appendRuns } from '../_lib/subagentsStore';
import { clearAutoOpen, openRun, subagents, visibleRuns } from '../_lib/subagentsStore';
import { agentThreadTab } from './AgentThreadPanel';
import { LaunchAgentDialog } from './LaunchAgentDialog';
import { RunElapsed, RUN_BADGE, RunControl } from './RunControl';
import { useRunHistory, useRunDetail } from './useRunHistory';

/** One fleet tab per session; the fleet is singular, so the id needs nothing else. */
export const SUBAGENTS_TAB_ID = 'subagents-fleet';

/**
 * How much of a run's own conversation a card carries: enough to read what it
 * is doing right now, not enough to read the run. The whole thread is one
 * click away in the run's tab.
 */
const CARD_THREAD_ENTRIES = 8;
const RUN_PAGE_SIZE = 12;

// Keep the grid and keyboard targets independent of journal lifetimes. Scrolling
// away unmounts ThreadView, releasing its hold on the shared transcript reader.
function RunPreview({ runId, renderThread }: { runId: string; renderThread: WebPluginSlotProps['renderThread'] }) {
  const slot = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const element = slot.current;
    if (!element || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      const last = entries.at(-1);
      if (last) setVisible(last.isIntersecting);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return (
    <div
      ref={slot}
      data-testid="run-stream"
      className="pointer-events-none flex max-h-64 min-h-24 flex-1 flex-col overflow-hidden border-t border-po-border-soft bg-po-deep"
    >
      {visible ? renderThread(runId, { limit: CARD_THREAD_ENTRIES, compact: true }) : null}
    </div>
  );
}

// A new page moves this boundary. Re-observe it when a large viewport still
// covers the next boundary, without refetching or subscribing to other runs.
function NextRunPage({ onNext }: { onNext: () => void }) {
  const boundary = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = boundary.current;
    if (!element || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.at(-1)?.isIntersecting) return;
      observer.disconnect();
      onNext();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [onNext]);
  return <div ref={boundary} aria-hidden="true" />;
}

/** The card's work line: a task binding wins; otherwise the delegation prompt. */
function WorkLine({ run }: { run: SubagentRun }) {
  const t = useT();
  const firstLine = run.promptWithheld
    ? t('team.ui.withheldThisTaskWasMarkedSensitive', 'Withheld: this task was marked sensitive.')
    : (run.task.split('\n').find((line) => line.trim() !== '') ?? '');
  if (run.taskRef) {
    return (
      <div className="flex items-center gap-2 px-3 pb-2.5">
        <Badge tone="violet" size="xs" className="shrink-0 rounded-sm bg-po-violet/10">
          {t('team.ui.taskUpper', 'TASK')} {run.taskRef}
        </Badge>
        <span data-testid="run-work" className="min-w-0 truncate text-base text-po-hi">
          {firstLine}
        </span>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2 px-3 pb-2.5">
      <span className="shrink-0 text-base font-medium text-po-dim">{t('team.ui.prompt', 'Prompt')}</span>
      <span data-testid="run-work" className="min-w-0 truncate text-base text-po-dim">
        {firstLine}
      </span>
    </div>
  );
}

/** Secondary navigation actions for a card; Stop and Clear come from the shared RunControl. */
function RunMenu({
  run,
  onOpenThread,
  onOpenDetail,
}: {
  run: SubagentRun;
  onOpenThread: () => void;
  onOpenDetail: () => void;
}) {
  const t = useT();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          data-testid={`run-menu-${run.runId}`}
          title={t('team.ui.whatThisRunCanDo', 'What this run can do')}
          aria-label={t('team.ui.runActions', 'Run actions')}
          onClick={(event) => event.stopPropagation()}
        >
          <KebabIcon className="h-3 w-3" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent data-testid={`run-menu-content-${run.runId}`}>
        <DropdownMenuItem data-testid={`run-open-${run.runId}`} onSelect={onOpenThread}>
          {t('team.ui.openThread', 'Open thread')}
        </DropdownMenuItem>
        <DropdownMenuItem data-testid={`run-detail-${run.runId}`} onSelect={onOpenDetail}>
          {t('team.ui.details', 'Details')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * One run in the grid: its live conversation under a header, on the host's own
 * transcript so a tool call reads the same here as in the session.
 *
 * The body is a glance, so it takes the newest entries only and does not take
 * the pointer: the whole card is the way into the run's tab.
 */
function RunCard({
  sessionId,
  allowed,
  shortId,
  run,
  stopping,
  renderThread,
  onOpenThread,
  onOpenDetail,
}: {
  sessionId: string;
  allowed: boolean;
  shortId: string;
  run: SubagentRun;
  stopping: boolean;
  renderThread: WebPluginSlotProps['renderThread'];
  onOpenThread: () => void;
  onOpenDetail: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const badge = RUN_BADGE(t)[run.state];
  const who = agentDisplay(run);
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onOpenThread();
    }
  };
  const metaParts = [
    run.toolCount !== undefined ? t('team.ui.toolCount', '{count} tools', { count: run.toolCount }) : undefined,
    run.tokens !== undefined
      ? t('team.ui.tokenCountShort', '{count} tk', { count: formatTokens(run.tokens, locale) })
      : undefined,
    run.model ? (run.model.split('/').pop() ?? run.model) : undefined,
  ].filter((part): part is string => Boolean(part));
  // A div rather than a button: the card carries a menu of its own, and a
  // button cannot contain another.
  return (
    <Panel
      asChild
      className={cn(
        'flex min-w-0 flex-col text-left transition-colors outline-none hover:border-po-blue/50 focus-within:border-po-blue',
        STATUS_EDGE[badge.tone],
      )}
    >
      <div data-testid={`run-card-${run.runId}`} data-run-state={run.state}>
        <div
          role="button"
          tabIndex={0}
          aria-label={t('team.ui.openAgentThread', 'Open {name} thread', { name: who.name })}
          data-testid={`run-open-card-${run.runId}`}
          className="flex min-h-0 flex-1 cursor-pointer flex-col outline-none"
          title={t('team.ui.openThisRunSOwnThreadInATab', "Open this run's own thread in a tab")}
          onClick={onOpenThread}
          onKeyDown={onKeyDown}
        >
          <div className="flex items-center gap-2 px-3 pt-2.5 pb-1.5">
            <AgentAvatar name={who.name} seed={who.seed} size="sm" />
            <span data-testid="run-agent" className="truncate text-base font-semibold text-po-hi">
              {who.name}
            </span>
            {who.role ? <span className="truncate text-sm text-po-dim">{who.role}</span> : null}
            <span className="min-w-0 flex-1" />
            <span className="shrink-0 text-sm text-po-dim">
              <RunElapsed run={run} />
            </span>
            <StatusBadge tone={badge.tone} data-testid="run-state">
              {badge.label}
            </StatusBadge>
          </div>
          <WorkLine run={run} />
          {/* The run's own journal, drawn by the host's timeline: the newest
              entries only, and inert, so the card stays one click. */}
          <RunPreview runId={run.runId} renderThread={renderThread} />
          {run.state === 'failed' && run.error ? (
            <span
              data-testid="run-error"
              className="truncate border-t border-po-border-soft px-3 py-1.5 text-sm text-po-red"
            >
              {t('team.ui.agentRunProblem', 'Po couldn’t finish this agent run.')}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2 border-t border-po-border-soft px-3 py-1.5">
          <span className="min-w-0 truncate text-sm text-po-dim">{metaParts.join(' · ')}</span>
          <span className="min-w-0 flex-1" />
          {allowed || isTerminalRun(run) ? (
            <RunControl key={run.runId} sessionId={sessionId} run={run} stopping={stopping} shortId={shortId} />
          ) : null}
          <RunMenu run={run} onOpenThread={onOpenThread} onOpenDetail={onOpenDetail} />
        </div>
      </div>
    </Panel>
  );
}

function SheetRow({ label, value, tone = 'text-po-dim' }: { label: string; value: string; tone?: string }) {
  return (
    <div className="flex gap-2.5">
      <span className="w-11 shrink-0 text-sm text-po-dim">{label}</span>
      <span className={`min-w-0 break-words text-base ${tone}`}>{value}</span>
    </div>
  );
}

function SheetBlock({ label, text, testId, tone }: { label: string; text: string; testId: string; tone?: string }) {
  return (
    <div className="flex flex-col gap-1 rounded-md border border-po-border bg-po-deep px-3 py-2.5">
      <span className="text-base font-medium text-po-dim">{label}</span>
      <pre
        data-testid={testId}
        className={`overflow-x-auto whitespace-pre-wrap break-words text-base leading-relaxed ${tone ?? 'text-po-text'}`}
      >
        {text}
      </pre>
    </div>
  );
}

/**
 * What the run was asked to do and what it was given to do it with, over the
 * grid rather than beside it: the conversation is on the card and in the run's
 * tab, so this reads as a definition and takes no width from the fleet.
 */
function RunDetailSheet({
  sessionId,
  allowed,
  shortId,
  run,
  stopping,
  onOpenThread,
  onClose,
}: {
  sessionId: string;
  allowed: boolean;
  shortId: string;
  run: SubagentRun;
  stopping: boolean;
  onOpenThread: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const badge = RUN_BADGE(t)[run.state];
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent data-testid="run-sheet" aria-describedby={undefined}>
        <SheetHeader closeLabel={t('team.ui.closeTheRunDetail', 'Close the run detail')}>
          <SheetTitle data-testid="sheet-agent">{agentRunLabel(run)}</SheetTitle>
          <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
          <span className="min-w-0 flex-1" />
          <span className="text-sm text-po-dim">
            <RunElapsed run={run} />
          </span>
          <Button variant="outline" size="xs" data-testid="sheet-open-thread" onClick={onOpenThread}>
            {t('team.ui.openThread', 'Open thread')}
            <ArrowRightIcon aria-hidden className="size-3" />
          </Button>
          {allowed || isTerminalRun(run) ? (
            <RunControl key={run.runId} sessionId={sessionId} run={run} stopping={stopping} shortId={shortId} />
          ) : null}
        </SheetHeader>
        <SheetBody>
          <div className="flex flex-col gap-1.5">
            <SheetRow label={t('team.detail.run', 'run')} value={run.runId} />
            {run.taskRef ? (
              <SheetRow label={t('team.detail.task', 'task')} value={run.taskRef} tone="text-po-violet" />
            ) : null}
            <SheetRow
              label={t('team.detail.model', 'model')}
              value={run.model ?? t('team.ui.theRuntimeDefaultLower', 'the runtime default')}
            />
            <SheetRow label={t('team.detail.cwd', 'cwd')} value={abbreviateCwd(run.cwd)} />
            <SheetRow
              label={t('team.detail.work', 'work')}
              value={`${run.toolCount === undefined ? t('team.detail.noTools', 'no tools') : t('team.ui.toolCount', '{count} tools', { count: run.toolCount })}${
                run.tokens === undefined
                  ? ''
                  : ' · ' + t('team.ui.tokenCountShort', '{count} tk', { count: formatTokens(run.tokens, locale) })
              }`}
            />
          </div>
          <SheetBlock
            label={t('team.ui.promptFromTheMainAgentUpper', 'PROMPT FROM THE MAIN AGENT')}
            testId="sheet-task"
            text={
              run.promptWithheld
                ? t('team.ui.withheldThisTaskWasMarkedSensitive', 'Withheld: this task was marked sensitive.')
                : run.task || t('team.ui.noPromptRecordedLower', '(no prompt recorded)')
            }
          />
          {run.summary ? (
            <SheetBlock label={t('team.ui.reportUpper', 'REPORT')} testId="sheet-summary" text={run.summary} />
          ) : null}
          {run.error ? (
            <SheetBlock
              label={t('team.ui.failureUpper', 'FAILURE')}
              testId="sheet-error"
              text={t('team.ui.agentRunProblem', 'Po couldn’t finish this agent run.')}
              tone="text-po-red"
            />
          ) : null}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

/**
 * The subagents tab: the focused session's fleet as a computed grid.
 *
 * Two columns when the tab is wide enough, one when narrow (a container query,
 * so the activity rail's width counts), and every card is the same height with
 * the run's own live conversation absorbing the slack, so the grid reads as a
 * fleet rather than a ragged list.
 * A card opens the run's tab; its menu opens the detail sheet over the grid.
 * The catalog and run settings share a centered dialog over the unchanged fleet.
 */
export function SubagentsPanel({
  sessionId,
  sessionContext,
  canInteract,
  ownerLiveStatus,
  surfaceVisible,
  renderThread,
  openTransientTab,
  fileTabFor,
}: WebPluginSlotProps) {
  const t = useT();
  const runs = useStore(subagents.store, (state) => visibleRuns(subagents.select(state, sessionId)));
  const { loaded, next, openRunId, stopRequested, autoOpenRunId } = useStore(subagents.store, (state) =>
    subagents.select(state, sessionId),
  );
  // Without a session there is no fleet to wait for.
  const loading = sessionId !== null && sessionContext?.sessionId === sessionId && !loaded;
  const shelf = useStore(catalog.store, (state) => catalog.select(state, sessionId));

  useEffect(() => {
    if (sessionId === null || !shelf.open) return;
    return loadCatalog(sessionId);
  }, [sessionId, shelf.open]);

  useEffect(() => {
    if (autoOpenRunId === undefined || sessionId === null) return;
    const run = runs.find((candidate) => candidate.runId === autoOpenRunId);
    if (!run) return;
    openTransientTab(agentThreadTab(run));
    clearAutoOpen(sessionId);
  }, [autoOpenRunId, runs, sessionId, openTransientTab]);

  const loadMore = useRunHistory(sessionId, next, appendRuns, readRuns);
  const shownRun = useRunDetail(
    sessionId,
    openRunId === undefined ? undefined : runs.find((run) => run.runId === openRunId),
    readRuns,
  );
  const stopping = (run: SubagentRun): boolean => stopRequested.includes(run.runId);
  const [page, setPage] = useState({ sessionId, count: RUN_PAGE_SIZE });
  const count =
    typeof IntersectionObserver === 'undefined'
      ? runs.length
      : page.sessionId === sessionId
        ? page.count
        : RUN_PAGE_SIZE;
  const nextPage = useCallback(() => setPage({ sessionId, count: count + RUN_PAGE_SIZE }), [sessionId, count]);
  const allowed = canControl({ canInteract, ownerLiveStatus, surfaceVisible });
  const runningTally = runs.filter((run) => run.state === 'running' || run.state === 'queued').length;
  const doneTally = runs.filter((run) => run.state === 'done').length;
  const failedTally = runs.filter((run) => run.state === 'failed').length;

  const launchDisabledReason =
    sessionId === null
      ? t('team.ui.openSessionToLaunchAgent', 'Open a session to launch an agent.')
      : !allowed || sessionContext?.sessionId !== sessionId
        ? t('team.ui.sessionUnavailableForAgentLaunch', 'Agent launch is unavailable in this session.')
        : undefined;
  const showCatalog = (): void => {
    if (sessionId === null || launchDisabledReason !== undefined) return;
    openRun(sessionId, undefined);
    openCatalog(sessionId);
  };

  return (
    <div data-testid="subagents-panel" className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
      <div className="@container flex min-w-0 flex-1 flex-col overflow-y-auto px-3 py-3 sm:px-[26px] sm:py-[18px]">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pb-3">
          <span className="text-lg font-semibold text-po-hi">
            {t('team.ui.agentsThisSession', 'Agents · this session')}
          </span>
          <span className="hidden min-w-0 flex-1 sm:block" />
          <span data-testid="subagents-tally" className="order-3 w-full text-sm text-po-dim sm:order-none sm:w-auto">
            {runs.length === 0
              ? loading
                ? ''
                : t('team.ui.noRunsYetLower', 'no runs yet')
              : t('team.ui.runTally', '{running} running · {done} done · {failed} failed', {
                  running: runningTally,
                  done: doneTally,
                  failed: failedTally,
                })}
          </span>
          {/* An empty fleet offers the same step inside its card, so the header keeps one primary. */}
          {runs.length === 0 ? null : (
            <Button
              variant="primary"
              className="ml-auto sm:ml-0"
              data-testid="subagents-launch"
              title={
                launchDisabledReason ??
                t('team.ui.pickAnAgentFromTheCatalogAndLaunchIt', 'pick an agent from the catalog and launch it')
              }
              disabled={launchDisabledReason !== undefined}
              onClick={showCatalog}
            >
              {t('team.ui.newAgentRun', 'New agent run')}
            </Button>
          )}
        </div>
        {runs.length === 0 && loading ? (
          <LoadingState label={t('team.ui.loadingAgentRuns', 'Loading agent runs')} />
        ) : runs.length === 0 ? (
          <EmptyState
            data-testid="subagents-empty"
            icon={<UsersIcon />}
            title={t('team.ui.noRunsYet', 'No runs yet')}
            description={
              launchDisabledReason ??
              t('team.ui.startAnAgentRunToGetHelpWithYourWork', 'Start an agent run to get help with your work.')
            }
            action={{
              label: t('team.ui.newAgentRun', 'New agent run'),
              onAction: showCatalog,
              disabled: launchDisabledReason !== undefined,
              testId: 'subagents-launch',
            }}
          />
        ) : (
          <>
            <div data-testid="subagents-grid" className="grid grid-cols-1 gap-4 @2xl:grid-cols-2">
              {sessionId === null
                ? null
                : runs.slice(0, count).map((run) => (
                    <RunCard
                      allowed={allowed}
                      shortId={formatRunDisplay(run, runs).shortId}
                      key={run.runId}
                      sessionId={sessionId}
                      run={run}
                      stopping={stopping(run)}
                      renderThread={surfaceVisible === false ? () => null : renderThread}
                      onOpenThread={() => {
                        closeCatalog(sessionId);
                        openTransientTab(agentThreadTab(run));
                      }}
                      onOpenDetail={() => {
                        closeCatalog(sessionId);
                        openRun(sessionId, run.runId);
                      }}
                    />
                  ))}
            </div>
            {surfaceVisible !== false && (count < runs.length || next !== undefined) ? (
              <NextRunPage onNext={count < runs.length ? nextPage : loadMore} />
            ) : null}
            <span className="pt-3 text-sm text-po-dim">
              {t(
                'team.ui.clickACardToOpenTheRunSThreadUseTheCardMenuForDetails',
                "Click a card to open the run's thread. Use the menu for details, or Stop and Clear on the card.",
              )}
            </span>
          </>
        )}
      </div>
      {allowed && sessionId !== null && shelf.open ? (
        <LaunchAgentDialog
          sessionId={sessionId}
          openId={shelf.openId}
          agents={shelf.agents}
          loading={shelf.loading}
          warning={shelf.warning}
          cwd={shelf.cwd}
          models={shelf.models}
          initialTask={shelf.task}
          onRetry={() => {
            loadCatalog(sessionId);
          }}
          onClose={() => closeCatalog(sessionId)}
          onLaunched={() => closeCatalog(sessionId)}
          onSource={(agent) => {
            const tab = fileTabFor(agent.filePath);
            return tab
              ? () => {
                  closeCatalog(sessionId);
                  openTransientTab(tab);
                }
              : undefined;
          }}
        />
      ) : null}
      {shownRun && sessionId !== null ? (
        <RunDetailSheet
          allowed={allowed}
          shortId={formatRunDisplay(shownRun, runs).shortId}
          sessionId={sessionId}
          run={shownRun}
          stopping={stopping(shownRun)}
          onOpenThread={() => {
            openRun(sessionId, undefined);
            openTransientTab(agentThreadTab(shownRun));
          }}
          onClose={() => openRun(sessionId, undefined)}
        />
      ) : null}
    </div>
  );
}

/** The temporary tab the fleet opens in; opening it again only focuses it. */
export function subagentsTab(): TransientTab {
  return {
    id: SUBAGENTS_TAB_ID,
    label: 'Agents',
    translateLabel: (t) => t('team.activityGroup.label', 'Agents'),
    panel: SubagentsPanel,
  };
}
