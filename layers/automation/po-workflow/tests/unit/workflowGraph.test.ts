import { formatMessage } from '@agimon-ai/po-core/locale';
import { expect, it } from 'vitest';

import { RUNNING_WORKFLOW } from '../../src/extensions/workspaces/sessions/(frontend)/_components/dynamicWorkflow.fixtures';
import {
  activityCounts,
  activitySummary,
  statusDot,
  workflowGraph,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/dynamicWorkflowPresentation';

it('lays out sequences, parallel splits and merges, foreach parents, and unlabelled branches using tracked statuses', () => {
  const run = structuredClone(RUNNING_WORKFLOW);
  const before = structuredClone(run);
  const graph = workflowGraph(run);
  const node = (key: string) => graph.nodes.find((entry) => entry.id === `${run.key}:${key}`)!;
  const edge = (source: string, target: string) =>
    graph.edges.find((entry) => entry.source === node(source).id && entry.target === node(target).id)!;

  const plan = node('plan');
  const sources = node('gather-sources');
  const prices = node('fetch-prices');
  const assets = node('assets');
  const branch = node('decision');
  const report = node('report-failures');
  const summary = node('summarize');
  const gather = node('assets:gather');
  const check = node('assets:check');

  expect(plan.position.y).toBeLessThan(sources.position.y);
  expect(sources.position.y).toBe(prices.position.y);
  expect(sources.position.x + sources.width).toBeLessThan(prices.position.x);
  expect(sources.position.y + sources.height).toBeLessThan(assets.position.y);
  expect(edge('plan', 'gather-sources').status).toBe('completed');
  expect(edge('plan', 'fetch-prices').status).toBe('completed');
  expect(edge('gather-sources', 'assets').status).toBe('running');
  expect(edge('fetch-prices', 'assets').status).toBe('running');

  // Root phases and foreach groups have different keys. The running item supplies the nested preview.
  expect(plan.data.phase).toBe(run.groups[0]!.items[0]!.phases[0]);
  expect(assets.data.group?.key).toBe('root-item/assets');
  expect(assets.data.status).toBe('running');
  expect(gather.parentId).toBe(assets.id);
  expect(check.parentId).toBe(assets.id);
  expect(gather.position.y + gather.height).toBeLessThan(check.position.y);
  expect(check.position.x + check.width).toBeLessThan(assets.width);
  expect(check.position.y + check.height).toBeLessThan(assets.height);
  expect(gather.data.status).toBe('completed');
  expect(check.data.status).toBe('running');
  expect(check.data.phase?.agents[0]?.runId).toBe('child-1-check');
  expect(edge('assets:gather', 'assets:check').status).toBe('running');

  expect(assets.position.y + assets.height).toBeLessThan(branch.position.y);
  expect(branch.data.kind).toBe('branch');
  expect(report.position.y).toBe(summary.position.y);
  expect(branch.position.y + branch.height).toBeLessThan(report.position.y);
  expect(edge('assets', 'decision').status).toBe('pending');
  expect(edge('decision', 'report-failures').status).toBe('pending');
  expect(edge('decision', 'summarize').status).toBe('pending');
  expect(graph.edges).toHaveLength(8);
  expect(graph.edges.every((entry) => !('label' in entry))).toBe(true);
  expect(new Set(graph.nodes.map((entry) => entry.id)).size).toBe(graph.nodes.length);
  expect(run).toEqual(before);
  expect(workflowGraph(run)).toEqual(graph);

  expect(activityCounts(run)).toEqual({ total: 6, running: 3, done: 1, failed: 0 });
  expect(activitySummary([run, { ...run, status: 'completed' }], t)).toBe('1 running · 1 finished');
  expect(statusDot('stopped')).toBe('neutral');
  expect(statusDot('failed')).toBe('red');

  const rootOnly = structuredClone(run);
  rootOnly.groups = rootOnly.groups.filter((group) => group.concurrency !== undefined);
  rootOnly.shape = run.shape.children.find((shape) => shape.kind === 'foreach')!;
  expect(workflowGraph(rootOnly).nodes[0]?.data.group?.key).toBe('root-item/assets');

  const stopped = structuredClone(run);
  const stoppedPhase = stopped.groups[1]!.items[1]!.phases[1]!;
  stoppedPhase.status = 'stopped';
  stoppedPhase.error = 'Stopped intentionally';
  expect(workflowGraph(stopped).nodes.find((entry) => entry.id.endsWith('assets:check'))?.data.status).toBe('stopped');
});
const t = (_key: string, english: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(english, vars);
