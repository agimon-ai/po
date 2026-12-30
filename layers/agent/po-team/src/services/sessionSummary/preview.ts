import type { ChildRunSummary } from '../../types/webSubagents';

export function previewChildRuns(summaries: readonly ChildRunSummary[]) {
  return summaries
    .slice(0, 10)
    .filter(({ runId }) => typeof runId === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/u.test(runId))
    .map(({ runId, agent, state }) => ({
      runId,
      ...(typeof agent === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/u.test(agent) ? { agent } : {}),
      ...(state === 'completed' || state === 'failed' || state === 'stopped' ? { state } : {}),
    }));
}
