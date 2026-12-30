import { formatCollisionAwareShortIds, useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Dot,
  EmptyState,
  FlowGraph,
  type FlowGraphNode,
  Popover,
  PopoverContent,
  PopoverTrigger,
  StatusBadge,
  WorkflowIcon,
} from '@agimon-ai/po-web-components';

import type { DynamicWorkflowRun, DynamicWorkflowStatus } from '../../../../../types/dynamicWorkflow';
import {
  type DynamicWorkflowActivityProps,
  type DynamicWorkflowViewProps,
  type WorkflowGraphNode,
  MAX_GRAPH_ITEM_CELLS,
  activityCounts,
  activitySummary,
  statusDot,
  WORKFLOW_STATUS,
  workflowStatusLabel,
  workflowGraph,
} from './dynamicWorkflowPresentation';
import { WorkflowDuration } from './WorkflowDuration';

const statusColor = (status: DynamicWorkflowStatus) =>
  `var(--po-${statusDot(status) === 'neutral' ? 'dim' : statusDot(status)})`;

export function DynamicWorkflowActivity({
  runs,
  unlinkedAgents = [],
  connected = true,
  onOpen,
}: DynamicWorkflowActivityProps) {
  const t = useT();
  return (
    <div className="space-y-2">
      <p className="px-3 text-sm text-po-dim">
        {connected
          ? activitySummary(runs, t)
          : t('workflow.extra.connectionPausedShowingLastUpdate', 'Connection paused. Showing last update.')}
      </p>
      {unlinkedAgents.length > 0 && (
        <Button variant="ghost" size="sm" onClick={onOpen}>
          {t('workflow.ui.otherAgents', 'Other agents in this session ({count})', { count: unlinkedAgents.length })}
        </Button>
      )}
      {!runs.length && !unlinkedAgents.length && (
        <Button
          variant="ghost"
          size="card"
          onClick={onOpen}
          aria-label={t('workflow.ui.openDynamicWorkflows', 'Open dynamic workflows')}
        >
          <span className="text-base font-semibold text-po-hi">
            {t('workflow.ui.noWorkflowsYet', 'No workflows yet')}
          </span>
          <span className="text-sm text-po-dim">{t('workflow.ui.idle', 'Idle')}</span>
          <span className="text-sm text-po-blue">{t('workflow.ui.viewWorkflows', 'View workflows →')}</span>
        </Button>
      )}
      {runs.map((run) => {
        const counts = activityCounts(run);
        return (
          <Button
            key={run.key}
            variant="ghost"
            size="card"
            onClick={onOpen}
            aria-label={t('workflow.ui.openRun', 'Open {name}', { name: run.label })}
          >
            <span className="flex w-full items-center gap-3">
              <Dot tone={statusDot(run.status)} size="md" />
              <span className="min-w-0 flex-1 break-words text-base font-semibold text-po-hi">{run.label}</span>
              <span className="shrink-0 text-sm text-po-dim">{workflowStatusLabel(t, run.status)} ›</span>
            </span>
            {counts.total > 0 && (
              <>
                <span className="pl-5 text-sm text-po-dim">
                  {run.status === 'running'
                    ? t('workflow.dynamic.runningOf', '{count} of {total} running', {
                        count: counts.running,
                        total: counts.total,
                      })
                    : t('workflow.ui.itemCount', '{count} items', { count: counts.total })}{' '}
                  · {counts.done} {t('workflow.ui.done.lowercase', 'done')}{' '}
                  {counts.failed > 0 && (
                    <span className="text-po-red">
                      {' '}
                      · {counts.failed} {t('workflow.ui.failed.lowercase', 'failed')}
                    </span>
                  )}
                </span>
                <span
                  className="ml-5 flex h-1.5 overflow-hidden rounded-full bg-po-deep"
                  role="img"
                  aria-label={
                    counts.failed > 0
                      ? t(
                          'workflow.ui.progressCountsWithFailed',
                          '{done} done, {running} running, {failed} failed, {total} total',
                          {
                            done: counts.done,
                            running: counts.running,
                            failed: counts.failed,
                            total: counts.total,
                          },
                        )
                      : t('workflow.ui.progressCounts', '{done} done, {running} running, {total} total', {
                          done: counts.done,
                          running: counts.running,
                          total: counts.total,
                        })
                  }
                >
                  <span className="bg-po-green" style={{ width: `${(counts.done / counts.total) * 100}%` }} />
                  <span className="bg-po-yellow" style={{ width: `${(counts.running / counts.total) * 100}%` }} />
                  {counts.failed > 0 ? (
                    <span className="bg-po-red" style={{ width: `${(counts.failed / counts.total) * 100}%` }} />
                  ) : null}
                </span>
              </>
            )}
          </Button>
        );
      })}
    </div>
  );
}

type NodeContext = Pick<DynamicWorkflowViewProps, 'now' | 'onOpenAgent'> & {
  labels: ReadonlyMap<string, string>;
  expanded: string[];
};
export function WorkflowNode({
  labels,
  data,
  now,
  expanded,
  onOpenAgent,
}: Pick<WorkflowGraphNode, 'data'> & NodeContext) {
  const t = useT();
  const group = data.group;
  const cells = group?.items.slice(0, MAX_GRAPH_ITEM_CELLS) ?? [];
  return (
    <div
      className={
        data.kind === 'branch'
          ? 'relative flex h-full items-center justify-center text-base text-po-text'
          : 'h-full rounded-lg border bg-po-panel p-3 text-base text-po-text'
      }
      style={{
        borderColor:
          data.kind === 'foreach' && data.status === 'running' ? statusColor(data.status) : 'var(--po-border)',
      }}
    >
      {data.kind === 'branch' && (
        <svg viewBox="0 0 160 96" className="absolute inset-0 h-full w-full" aria-hidden="true">
          <polygon points="80,1 159,48 80,95 1,48" fill="var(--po-panel)" stroke="var(--po-border)" />
        </svg>
      )}
      <div className="relative flex items-center gap-3">
        <span aria-hidden="true" style={{ color: statusColor(data.status) }}>
          {data.kind === 'branch'
            ? '◇'
            : data.status === 'completed'
              ? '✓'
              : data.status === 'running'
                ? '●'
                : data.status === 'failed'
                  ? '×'
                  : '○'}
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate font-semibold text-po-hi" title={data.label}>
            {data.kind === 'foreach' ? t('workflow.ui.foreachCaption', 'foreach · ') : ''}
            {data.label}
          </p>
          <p className="text-sm text-po-dim">
            {group ? (
              t('workflow.ui.itemCount', '{count} items', { count: group.total }) +
              (group.concurrency
                ? t('workflow.ui.concurrencyLowerCaption', ' · up to {count} at once', { count: group.concurrency })
                : '')
            ) : (
              <>
                {workflowStatusLabel(t, data.status)}
                {data.phase?.startedAt === undefined ? null : (
                  <>
                    {' '}
                    ·{' '}
                    <WorkflowDuration
                      seconds
                      startedAt={data.phase.startedAt}
                      endedAt={data.phase.finishedAt}
                      now={now}
                      running={data.status === 'running'}
                    />
                  </>
                )}
              </>
            )}
          </p>
        </div>
        {data.phase?.agents.map((agent) => (
          <Button
            key={String(agent.session) + agent.runId}
            variant="link"
            size="sm"
            className="shrink-0 px-1"
            aria-label={t('workflow.ui.openAgentTranscript', 'Open {name} agent {number} transcript', {
              name: data.label,
              number: labels.get(agent.runId)!,
            })}
            onClick={() => onOpenAgent(agent.runId, agent.session)}
          >
            {labels.get(agent.runId)} ↗
          </Button>
        ))}
      </div>
      {data.phase?.status === 'failed' && (
        <p className="truncate text-sm text-po-red" role="alert">
          {t('workflow.ui.workflowStepProblem', 'Po couldn’t finish this step.')}
        </p>
      )}
      {data.kind === 'foreach' && (
        <div className="absolute inset-x-3 bottom-3 flex flex-wrap gap-1.5">
          {cells.map((item) => (
            <Popover key={item.key} defaultOpen={expanded.includes(item.key)}>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  aria-label={`${item.label}, ${workflowStatusLabel(t, item.status)}`}
                  className="h-8 min-w-8 rounded-md border bg-po-bg px-2 text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-po-green"
                  style={{ color: statusColor(item.status), borderColor: statusColor(item.status) }}
                >
                  {item.index + 1}
                </button>
              </PopoverTrigger>
              <PopoverContent className="max-w-sm gap-3 p-3">
                <h3 className="text-base font-semibold text-po-hi">{item.label}</h3>
                {item.phases.map((phase) => (
                  <div key={phase.key} className="space-y-1 text-sm">
                    <p className="flex items-center gap-2 text-po-text">
                      <Dot tone={statusDot(phase.status)} />
                      {phase.label} · {workflowStatusLabel(t, phase.status)}
                      {phase.startedAt !== undefined && (
                        <>
                          {' '}
                          ·{' '}
                          <WorkflowDuration
                            seconds
                            startedAt={phase.startedAt}
                            endedAt={phase.finishedAt}
                            now={now}
                            running={phase.status === 'running'}
                          />
                        </>
                      )}
                    </p>
                    {phase.status === 'failed' && (
                      <p className="text-po-red">
                        {t('workflow.ui.workflowStepProblem', 'Po couldn’t finish this step.')}
                      </p>
                    )}
                    {phase.agents.map((agent) => (
                      <Button
                        key={String(agent.session) + agent.runId}
                        variant="link"
                        size="sm"
                        onClick={() => onOpenAgent(agent.runId, agent.session)}
                        aria-label={t('workflow.ui.openAgentTranscript', 'Open {name} agent {number} transcript', {
                          name: phase.label,
                          number: labels.get(agent.runId)!,
                        })}
                      >
                        {' '}
                        {labels.get(agent.runId)} ↗{' '}
                      </Button>
                    ))}
                    {!phase.agents.length && (
                      <p className="text-po-dim">{t('workflow.ui.noAgentTranscript', 'No agent transcript')}</p>
                    )}
                  </div>
                ))}
              </PopoverContent>
            </Popover>
          ))}
          {group && group.total > cells.length && (
            <Popover>
              <PopoverTrigger asChild>
                <button
                  type="button"
                  data-testid={`dynamic-group-more-${group.key}`}
                  className="self-center rounded px-1.5 py-0.5 text-sm text-po-blue hover:bg-po-bg focus-visible:outline focus-visible:outline-2 focus-visible:outline-po-green"
                >
                  {t('workflow.ui.moreCount', '+{count} more', { count: group.total - cells.length })}
                </button>
              </PopoverTrigger>
              <PopoverContent className="max-h-80 max-w-sm space-y-3 overflow-auto p-3">
                <h3 className="text-base font-semibold text-po-hi">
                  {t('workflow.ui.moreItemsHeading', 'More items ({count})', { count: group.total - cells.length })}
                </h3>
                {group.items.slice(cells.length).map((item) => (
                  <div
                    key={item.key}
                    className="space-y-1 border-t border-po-border-soft pt-2 first:border-t-0 first:pt-0"
                  >
                    <p className="flex items-center gap-2 text-sm font-semibold text-po-hi">
                      <Dot tone={statusDot(item.status)} />
                      <span className="min-w-0 flex-1 truncate">{item.label}</span>
                      <span className="shrink-0 font-normal text-po-dim">{workflowStatusLabel(t, item.status)}</span>
                    </p>
                    {item.phases.map((phase) => (
                      <div key={phase.key} className="space-y-0.5 pl-4 text-sm">
                        <p className="text-po-text">
                          {phase.label} · {workflowStatusLabel(t, phase.status)}
                        </p>
                        {phase.status === 'failed' ? (
                          <p className="text-po-red">
                            {t('workflow.ui.workflowStepProblem', 'Po couldn’t finish this step.')}
                          </p>
                        ) : null}
                        {phase.agents.map((agent) => (
                          <Button
                            key={String(agent.session) + agent.runId}
                            variant="link"
                            size="sm"
                            onClick={() => onOpenAgent(agent.runId, agent.session)}
                            aria-label={t('workflow.ui.openAgentTranscript', 'Open {name} agent {number} transcript', {
                              name: phase.label,
                              number: labels.get(agent.runId)!,
                            })}
                          >
                            {' '}
                            {labels.get(agent.runId)} ↗{' '}
                          </Button>
                        ))}
                      </div>
                    ))}
                  </div>
                ))}
                {group.total > group.items.length ? (
                  <p className="text-sm text-po-dim">
                    {t('workflow.ui.showingItems', 'Showing {shown} of {total} items.', {
                      shown: group.items.length,
                      total: group.total,
                    })}
                  </p>
                ) : null}
              </PopoverContent>
            </Popover>
          )}
        </div>
      )}
    </div>
  );
}

function RunGraph({
  labels,
  run,
  now,
  defaultExpandedKeys = [],
  onOpenAgent,
}: { labels: ReadonlyMap<string, string>; run: DynamicWorkflowRun } & Omit<DynamicWorkflowViewProps, 'runs'>) {
  const t = useT();
  const graph = workflowGraph(run, t);
  const contentBottom = graph.nodes.reduce((max, node) => Math.max(max, node.position.y + node.height), 0);
  const height = Math.max(260, Math.min(720, Math.ceil(contentBottom + 96)));
  return (
    <FlowGraph
      height={height}
      nodes={graph.nodes}
      edges={graph.edges.map(({ status, ...edge }) => ({
        ...edge,
        tone: status === 'running' ? 'active' : status === 'pending' ? 'pending' : 'idle',
      }))}
      renderNode={(node: FlowGraphNode<WorkflowGraphNode['data']>) => (
        <WorkflowNode
          labels={labels}
          data={node.data}
          now={now}
          expanded={defaultExpandedKeys}
          onOpenAgent={onOpenAgent}
        />
      )}
    />
  );
}

export function DynamicWorkflowView({
  unlinkedAgents = [],
  runs,
  connected = true,
  ...props
}: DynamicWorkflowViewProps) {
  const t = useT();
  const labels = formatCollisionAwareShortIds([
    ...runs.flatMap((run) =>
      run.groups.flatMap((group) =>
        group.items.flatMap((item) => item.phases.flatMap((phase) => phase.agents.map((a) => a.runId))),
      ),
    ),
    ...unlinkedAgents.map((a) => a.runId),
  ]);
  const other = t('workflow.ui.otherAgents', 'Other agents in this session ({count})', {
    count: unlinkedAgents.length,
  });

  return (
    <section
      className="min-w-0 space-y-4 bg-po-bg p-4 text-po-text"
      aria-label={t('workflow.ui.dynamicWorkflows', 'Dynamic workflows')}
    >
      {!connected && (
        <output className="block text-sm text-po-dim">
          {' '}
          {t(
            'workflow.ui.connectionPausedTheseAreTheLastReportedWorkflowStates',
            'Connection paused. These are the last reported workflow states.',
          )}{' '}
        </output>
      )}
      {unlinkedAgents.length > 0 && (
        <details open={runs.length === 0}>
          <summary className="cursor-pointer py-2 text-base font-semibold text-po-hi">{other}</summary>
          {unlinkedAgents.map((agent) => (
            <Button
              key={String(agent.session) + agent.runId}
              size="sm"
              variant="ghost"
              onClick={() => props.onOpenAgent(agent.runId, agent.session)}
            >
              {labels.get(agent.runId)} · {workflowStatusLabel(t, agent.status)}
            </Button>
          ))}
        </details>
      )}
      {!runs.length && !unlinkedAgents.length && (
        <EmptyState
          surface="plain"
          icon={<WorkflowIcon />}
          title={t('workflow.ui.noWorkflowsYet', 'No workflows yet')}
          description={t(
            'workflow.ui.workflowsAppearHereWhenPoStartsThemYouCanCarryOnWithYourConversation',
            'Workflows appear here when Po starts them. You can carry on with your conversation.',
          )}
        />
      )}
      {runs.map((run) => (
        <article key={run.key} className="overflow-hidden rounded-lg border border-po-border">
          <header className="space-y-1 p-4">
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="break-words text-lg font-semibold text-po-hi">{run.label}</h2>
              <StatusBadge tone={WORKFLOW_STATUS[run.status].tone}>{workflowStatusLabel(t, run.status)}</StatusBadge>
            </div>
            <p className="text-sm text-po-dim">
              {run.status === 'running' ? (
                <>
                  {t('workflow.ui.started', 'Started')}{' '}
                  <WorkflowDuration
                    seconds
                    startedAt={run.startedAt}
                    endedAt={run.finishedAt}
                    running
                    now={props.now}
                  />{' '}
                  {t('workflow.ui.ago', 'ago')}
                </>
              ) : (
                <WorkflowDuration
                  seconds
                  startedAt={run.startedAt}
                  endedAt={run.finishedAt}
                  running={false}
                  now={props.now}
                />
              )}
            </p>
            {run.executionStatus !== run.status &&
              (run.executionStatus === 'failed' || run.executionStatus === 'running') && (
                <p className="text-sm text-po-dim">
                  {t('workflow.ui.executionState', 'Execution: {state}', {
                    state: workflowStatusLabel(t, run.executionStatus),
                  })}
                </p>
              )}
            {run.status === 'failed' && (
              <p className="text-sm text-po-red" role="alert">
                {t('workflow.ui.workflowRunProblem', 'Po couldn’t finish this workflow run.')}
              </p>
            )}
          </header>
          <RunGraph labels={labels} run={run} {...props} />
        </article>
      ))}
    </section>
  );
}
