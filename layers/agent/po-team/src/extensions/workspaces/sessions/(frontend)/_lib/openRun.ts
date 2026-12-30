import type { TransientTab } from '@agimon-ai/po-core/web';

import type {
  RunResolution,
  SubagentOpenRunAction,
  SubagentRun,
  TaskRunTarget,
} from '../../../../../types/webSubagents';
import type { ReadRuns } from '../_components/useRunHistory';

export function makeOpenRunAction(
  select: (sessionId: string) => { runs: SubagentRun[]; next?: number },
  read: ReadRuns,
  tab: (run: SubagentRun, origin: TaskRunTarget) => TransientTab,
): SubagentOpenRunAction {
  function listed({ sessionId, runId, identity }: TaskRunTarget) {
    const { runs, next } = select(sessionId);
    if (runId !== undefined) return runs.find((row) => row.runId === runId);
    if (!identity || next !== undefined) return undefined;
    const matches = runs.filter((row) => row.identity === identity);
    return matches.length === 1 ? matches[0] : undefined;
  }
  function open(run: SubagentRun, target: TaskRunTarget) {
    return tab(run.promptWithheld ? { ...run, task: '' } : run, { ...target });
  }
  return {
    version: 1,
    createTab(target) {
      const run = listed(target);
      return run ? open(run, target) : undefined;
    },
    async resolveRun(target, signal): Promise<RunResolution> {
      const { sessionId, runId, anchor, returnTab, taskContext } = target;
      if (signal.aborted || !sessionId) return { state: 'unavailable' };
      let run = listed(target);
      if (!run && runId) {
        try {
          const page = await read(sessionId, { runId }, signal);
          run = page.runs.find((row) => row.runId === runId);
        } catch {
          return { state: 'unavailable' };
        }
      }
      if (signal.aborted) return { state: 'unavailable' };
      if (!run) return { state: 'missing' };
      // The run API has sections, not addressable transcript event IDs.
      const available =
        run.state === 'running'
          ? 'live'
          : run.state === 'failed' && run.error
            ? 'failure'
            : run.state === 'done' && run.summary
              ? 'result'
              : undefined;
      const section = anchor?.kind === available ? available : undefined;
      return {
        state: 'available',
        tab: open(run, {
          sessionId,
          runId: run.runId,
          returnTab,
          taskContext,
          ...(section ? { anchor: { kind: section } } : {}),
        }),
        ...(section ? { section } : {}),
      };
    },
  };
}

/** In-app handoff only. The host owns cancellation, deadlines and generation changes. */
export function teamResolver(
  action: SubagentOpenRunAction,
): NonNullable<import('@agimon-ai/po-core/web').ActivityGroupContribution['resolveTransientTab']> {
  return async ({ descriptor }, { sessionId, signal, slotProps }) => {
    const status = slotProps.ownerLiveStatus;
    if (
      !status ||
      status.connection !== 'connected' ||
      status.freshness !== 'live' ||
      status.authorization === 'denied' ||
      status.authorization === 'unknown' ||
      slotProps.sessionId !== sessionId
    )
      return { status: 'denied', reason: 'authorization' };
    const runId = descriptor.params.runId;
    if (
      descriptor.v !== 1 ||
      descriptor.kind !== 'team-run' ||
      typeof runId !== 'string' ||
      !runId.trim() ||
      signal.aborted
    )
      return { status: 'unavailable', reason: 'target' };
    const result = await action.resolveRun?.({ sessionId, runId }, signal);
    const latest = slotProps.resolveSessionLiveStatus?.(sessionId) ?? slotProps.ownerLiveStatus;
    if (latest?.authorization === 'denied' || latest?.authorization === 'unknown')
      return { status: 'denied', reason: 'authorization' };
    if (signal.aborted || latest?.authGeneration !== status.authGeneration)
      return { status: 'stale-generation', reason: 'generation' };
    return result?.state === 'available'
      ? { status: 'resolved', tab: result.tab }
      : { status: 'unavailable', reason: 'run' };
  };
}
