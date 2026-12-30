import { watchPanelReads, useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { type AgentState, AgentAvatar, ArrowRightIcon, Button, LoadingState } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useMemo, useState } from 'react';

import { SUBAGENT_RUNS_TYPE, type ChildRunSummary, type SubagentRun } from '../../../../../../types/webSubagents';
import { agentThreadTab } from '../../_components/AgentThreadPanel';
import { RunElapsed } from '../../_components/RunControl';
import { subagentsTab } from '../../_components/SubagentsPanel';
import { openCatalog } from '../../_lib/catalogStore';
import { canControl } from '../../_lib/control';
import { agentDisplay } from '../../_lib/format';
import { loadAgentPreview, subagents, visibleRuns } from '../../_lib/subagentsStore';
import { subagentStateLabel } from '../../tool/_lib/toolText';

const AVATAR_STATE: Readonly<Record<SubagentRun['state'], AgentState>> = {
  queued: 'waiting',
  running: 'running',
  done: 'done',
  failed: 'failed',
  stopped: 'done',
};

/** Prefer the assignment over transient activity. */
function detail(run: SubagentRun, t: (key: string, fallback: string) => string): string {
  if (run.state === 'failed') return t('team.ui.agentRunProblem', 'Po couldn’t finish this agent run.');
  const task = run.promptWithheld ? '' : run.task.trim().split('\n', 1)[0];
  if (task) return task;
  if (run.summary) return run.summary.split('\n').find((line) => line.trim() !== '') ?? '';
  return run.currentTool ?? run.tail.at(-1) ?? (run.state === 'running' ? '' : subagentStateLabel(run.state, t));
}

/**
 * The agents group's body in the activity dock: the session's runs, each a
 * row that opens the run's own conversation in a temporary tab. This replaces
 * the runtime's footer one-liner, which only says whether anything is running.
 */
export function AgentsActivitySection({
  sessionApiTransport,
  authGeneration,
  workspaceId,
  holdSessionChannelTypes,
  canInteract,
  surfaceVisible,
  ownerLiveStatus,
  sessionId,
  sessionContext,
  openTransientTab,
}: WebPluginSlotProps) {
  const t = useT();
  const allowed = canControl({ canInteract, surfaceVisible, ownerLiveStatus });
  const { loaded, runs } = useStore(subagents.store, (state) => {
    const session = subagents.select(state, sessionId);
    const relevant = visibleRuns(session).filter(
      (run) => run.state === 'queued' || run.state === 'running' || run.state === 'failed',
    );
    return { loaded: session.loaded, runs: relevant };
  });

  const denied = ownerLiveStatus?.authorization === 'denied';
  const request = useMemo(
    () =>
      sessionId && sessionApiTransport && !denied
        ? { sessionId, sessionApiTransport, workspaceId, authGeneration }
        : undefined,
    [sessionId, sessionApiTransport, workspaceId, authGeneration, denied],
  );
  const [preview, setPreview] = useState<{ request: typeof request; rows: ChildRunSummary[] }>();
  useEffect(() => {
    if (denied && sessionId) return subagents.drop(sessionId);
    if (!request || surfaceVisible === false) return;
    return watchPanelReads(
      request.sessionId,
      () => holdSessionChannelTypes?.(request.sessionId, [SUBAGENT_RUNS_TYPE]),
      (signal, live) => {
        void loadAgentPreview(request.sessionId, request.sessionApiTransport, signal, live).then((rows) => {
          if (!signal.aborted && rows) setPreview(rows.length ? { request, rows } : undefined);
        });
      },
    );
  }, [request, sessionId, denied, surfaceVisible, holdSessionChannelTypes]);
  if (denied) return null;
  if (!loaded && request && preview?.request === request) {
    return (
      <div data-testid="activity-agent-runs" className="flex flex-col gap-0.5">
        {preview.rows.map(({ runId, agent, state }) => (
          <div key={runId} className="flex min-w-0 items-center gap-2 px-1 py-1">
            <span className="truncate text-base font-semibold text-po-hi">{agent || t('team.ui.agent', 'Agent')}</span>
            <span className="shrink-0 text-sm text-po-dim">
              {state ? subagentStateLabel(state, t) : t('team.state.unknown', 'unknown')}
            </span>
          </div>
        ))}
      </div>
    );
  }

  const launchDisabledReason =
    sessionId === null
      ? t('team.ui.openSessionToLaunchAgent', 'Open a session to launch an agent.')
      : !allowed || sessionContext?.sessionId !== sessionId
        ? t('team.ui.sessionUnavailableForAgentLaunch', 'Agent launch is unavailable in this session.')
        : undefined;
  const launchAgent = (): void => {
    if (sessionId === null || launchDisabledReason !== undefined) return;
    openCatalog(sessionId);
    openTransientTab(subagentsTab());
  };

  if (launchDisabledReason === undefined && !loaded) {
    return (
      <LoadingState
        size="inline"
        data-testid="activity-agents-loading"
        label={t('team.ui.loadingAgentRuns', 'Loading agent runs')}
      />
    );
  }

  if (runs.length === 0) {
    return (
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <p data-testid="activity-summary-agents" className="text-sm text-po-dim">
          {t('team.ui.idle', 'Idle')}
        </p>
        <Button
          variant="link"
          size="sm"
          data-testid="activity-agents-launch"
          className="h-auto gap-1 px-0 text-sm text-po-green"
          disabled={launchDisabledReason !== undefined}
          title={launchDisabledReason}
          onClick={launchAgent}
        >
          {t('team.ui.launchAnAgent', 'Launch an agent')}
          <ArrowRightIcon aria-hidden className="size-3.5" />
        </Button>
      </div>
    );
  }

  return (
    <div data-testid="activity-agent-runs" className="flex flex-col gap-0.5">
      <div className="flex items-center justify-end pb-0.5">
        <span className="flex-1 text-sm text-po-dim">
          {t('team.ui.control.tally', '{running} running · {failed} failed', {
            running: runs.filter((r) => r.state !== 'failed').length,
            failed: runs.filter((r) => r.state === 'failed').length,
          })}
        </span>
        <Button
          variant="link"
          size="xs"
          data-testid="activity-agents-launch"
          className="h-auto gap-1 px-1 text-xs text-po-green"
          disabled={launchDisabledReason !== undefined}
          title={launchDisabledReason}
          onClick={launchAgent}
        >
          {t('team.ui.launch', 'Launch')}
          <ArrowRightIcon aria-hidden className="size-3" />
        </Button>
      </div>
      {runs.map((run) => {
        const who = agentDisplay(run);
        const description = detail(run, t);
        return (
          <Button
            key={run.runId}
            variant="ghost"
            size="card"
            data-testid={`activity-run-${run.runId}`}
            data-run-state={run.state}
            title={t('team.ui.openThisRunSConversation', "Open this run's conversation")}
            onClick={() => {
              if (sessionId === null) return;
              openTransientTab(agentThreadTab(run));
            }}
            className="min-w-0 gap-0.5 rounded-md px-1 py-1 hover:bg-po-panel"
          >
            <span className="flex min-w-0 items-center gap-2">
              <AgentAvatar name={who.name} seed={who.seed} state={AVATAR_STATE[run.state]} size="sm" />
              <span className="flex min-w-0 flex-1 flex-col text-left">
                <span className="truncate text-base font-semibold text-po-hi">
                  {who.name}
                  {who.role && (
                    <span className="text-sm font-normal text-po-dim" title={who.role}>
                      {' '}
                      · {who.role}
                    </span>
                  )}
                </span>
                {description ? (
                  <span className={`truncate text-sm ${run.state === 'failed' ? 'text-po-red' : 'text-po-dim'}`}>
                    {description}
                  </span>
                ) : null}
              </span>
              <span className="shrink-0 self-start text-sm text-po-dim">
                <RunElapsed run={run} />
              </span>
            </span>
          </Button>
        );
      })}
    </div>
  );
}
