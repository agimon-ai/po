import { HOME_ENTITY_LIMIT } from '@agimon-ai/po-core/hubChannel';

import type { SubagentRun, RunPage } from '../../types/webSubagents';

// Reserve room for channel and protocol envelopes inside a 1 MiB transfer budget.
const PAGE_BYTES = 768 * 1024;
const encoder = new TextEncoder();

function preview(run: SubagentRun): SubagentRun {
  const row = { ...run };
  if (row.promptWithheld) row.task = '';
  for (const key of [
    'task',
    'summary',
    'error',
    'currentTool',
    'agentDescription',
    'agentFilePath',
    'cwd',
    'model',
    'thinking',
    'taskRef',
    'agent',
    'rawState',
  ] as const) {
    const text = row[key];
    if (text && text.length > 160) {
      row[key] = text.slice(0, 159) + '…';
      row.hasDetail = true;
    }
  }
  if (row.tail?.length) {
    row.tail = [];
    row.hasDetail = true;
  }
  return row;
}

/** Live rows first, then most recently started. Keep small fleets in their existing display order. */
function orderedRuns(source: readonly SubagentRun[]) {
  const active = (run: SubagentRun) => Number(run.state === 'running' || run.state === 'queued');
  return source.length > 256 ? [...source].sort((a, b) => active(b) - active(a) || b.startedAt - a.startedAt) : source;
}

/** The direct bus carries these summaries separately from the pageable Team history. */
export function homeRuns(source: readonly SubagentRun[], incomplete = false) {
  const eligible = orderedRuns(source).filter((run) => run.purpose !== 'background-review');
  return {
    partial: incomplete || eligible.length > HOME_ENTITY_LIMIT,
    runs: eligible.slice(0, HOME_ENTITY_LIMIT).map((run) => {
      const { runId, startedAt, lastUpdate, state, taskRef, task, agent, error, currentTool } = preview(run);
      return { runId, startedAt, lastUpdate, state, taskRef, task, agent, error, currentTool };
    }),
  };
}

export function runPage(source: readonly SubagentRun[], offset = 0): RunPage {
  const ordered = orderedRuns(source);
  const runs: SubagentRun[] = [];
  let bytes = 0;
  for (const run of ordered.slice(offset, offset + 256)) {
    const row = preview(run);
    bytes += encoder.encode(JSON.stringify(row)).byteLength + 1;
    if (bytes > PAGE_BYTES) break;
    runs.push(row);
  }
  const next = offset + runs.length;
  return next < source.length ? { runs, next } : { runs };
}
