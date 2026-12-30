import { formatMessage } from '@agimon-ai/po-core/locale';
import { describe, expect, it } from 'vitest';

import {
  matchesWorkflowChildTool,
  WORKFLOW_CHILD_TOOL_NAMES,
  workflowChildSummary,
  workflowChildToolTitle,
  workflowChildView,
} from '../src/extensions/workspaces/sessions/(frontend)/tool/_lib/workflowChildToolView';
import {
  formatToolTimestamp,
  workflowFailureReason,
  workflowStructuredView,
} from '../src/extensions/workspaces/sessions/(frontend)/tool/_lib/workflowToolRender';
import { createWorkflowChildTools } from '../src/services/workflowNamespace';

const t = (_key: string, english: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(english, vars);

const text = (value: string) => ({ content: [{ type: 'text', text: value }], details: undefined });
const json = (value: unknown) => text(JSON.stringify(value, null, 2));

describe('workflow child tool names', () => {
  it('matches every name the runtime registers for a lead and a child', () => {
    const resolve = async () => ({}) as never;
    const lead = createWorkflowChildTools({
      sessionId: 's',
      assertAvailable: () => undefined,
      capability: { role: 'lead', spawnChild: resolve, childStatus: resolve, children: resolve },
    });
    const child = createWorkflowChildTools({
      sessionId: 's',
      assertAvailable: () => undefined,
      capability: { role: 'child', reportCriteria: async () => undefined, reviewArtifacts: resolve },
    });
    const names = [...lead, ...child].map((tool) => tool.name).sort();
    expect(names).toEqual([...WORKFLOW_CHILD_TOOL_NAMES].sort());
    for (const name of names) expect(matchesWorkflowChildTool(name)).toBe(true);
    expect(matchesWorkflowChildTool('workflow_run')).toBe(false);
  });
});

describe('workflow child tool views', () => {
  it('keeps the job whole in the header and counts the inputs', () => {
    expect(workflowChildSummary(t, 'workflow_spawn_child', { job: 'review', prompt: 'p', inputs: { a: 1 } })).toEqual({
      primary: 'review',
      detail: ['1 input'],
    });
    expect(
      workflowChildSummary(t, 'workflow_report_criteria', {
        results: { a: { status: 'checked' }, b: { status: 'not-met', feedback: 'x' } },
      }),
    ).toEqual({ primary: '2 criteria', detail: ['1 not met'] });
    expect(workflowChildSummary(t, 'workflow_children', {})).toEqual({ detail: [] });
  });

  it('parses an invocation into a figure, a chip, facts, and the reported error', () => {
    const view = workflowChildView(
      t,
      'workflow_child_status',
      {},
      json({
        invocationId: 'inv-1',
        job: 'migrate',
        state: 'failed',
        sessionIds: ['a', 'b'],
        startedAt: '2025-01-14T09:01:00.000Z',
        error: 'conflict',
      }),
    );
    expect(view).toMatchObject({
      headline: 'migrate',
      chip: { label: 'failed', tone: 'red' },
      error: 'conflict',
      facts: [
        { label: 'invocation', value: 'inv-1' },
        { label: 'started', value: formatToolTimestamp('2025-01-14T09:01:00.000Z') },
        { label: 'sessions', value: '2' },
      ],
    });
  });

  it('lays out the children status as criteria and invocation rows', () => {
    const view = workflowChildView(
      t,
      'workflow_children',
      {},
      json({
        lead: 'lead',
        continuations: 1,
        maxContinuations: 3,
        criteria: [
          { key: 'a', description: '', verifiedBy: 'j', status: 'checked' },
          { key: 'b', description: '', verifiedBy: 'j', status: 'not-met' },
        ],
        invocations: [{ invocationId: 'i', job: 'j', state: 'running', sessionIds: [], startedAt: 'x' }],
      }),
    );
    expect(view.headline).toBe('1/2 criteria checked');
    expect(view.facts).toContainEqual({ label: 'continuations', value: '1/3' });
    expect(view.sections.map((section) => section.title)).toEqual(['Criteria', 'Children']);
    expect(view.sections[0]?.rows[1]?.chip).toEqual({ label: 'not met', tone: 'yellow' });
  });

  it('counts valid criterion states independently of their display labels', () => {
    const result = json({
      lead: 'lead',
      criteria: [{ key: 'a', status: 'checked' }, { key: 'b', status: 'unchecked' }, { status: 'checked' }],
      invocations: [],
    });
    const chinese = (key: string, english: string, vars?: Readonly<Record<string, string | number>>) =>
      formatMessage(key === 'workflow.child.state.checked' ? '已验证' : english, vars);
    const view = workflowChildView(chinese, 'workflow_children', {}, result);
    expect(view.headline).toBe('1/2 criteria checked');
    expect(view.sections[0]!.rows[0]!.chip!.label).toBe('已验证');
    expect(workflowChildView(t, 'workflow_children', {}, result).sections[0]!.rows[0]!.chip!.label).toBe('checked');
  });

  it('omits artifact bodies and criteria feedback', () => {
    const artifacts = workflowChildView(
      t,
      'workflow_review_artifacts',
      {},
      json({ revision: 'r1', artifacts: { 'a.md': 'one\ntwo' } }),
    );
    expect(artifacts.sections[0]?.rows).toEqual([{ key: 'a.md', title: 'a.md', detail: '2 lines' }]);
    const report = workflowChildView(
      t,
      'workflow_report_criteria',
      { results: { a: { status: 'not-met', feedback: 'secret' } } },
      json(null),
    );
    expect(JSON.stringify(report)).not.toContain('secret');
  });

  it('lays out unknown JSON and keeps plain text only when it does not parse', () => {
    const unknown = workflowChildView(t, 'workflow_children', {}, json({ surprise: 'yes', count: 2 }));
    expect(unknown.text).toBeUndefined();
    expect(unknown.facts).toEqual([
      { label: 'surprise', value: 'yes' },
      { label: 'count', value: '2' },
    ]);
    expect(workflowChildView(t, 'workflow_children', {}, text('plain\nlines')).text).toEqual(['plain', 'lines']);
  });
});

describe('workflow tool structured results', () => {
  it('reads the reason out of an error payload or plain text', () => {
    expect(workflowFailureReason(t, json({ error: 'no such run' }))).toBe('no such run');
    expect(workflowFailureReason(t, text('Workflow file not found.'))).toBe('Workflow file not found.');
    expect(workflowFailureReason(t, null, 'from output')).toBe('from output');
    expect(workflowFailureReason(t, null)).toBe('Unknown workflow error');
  });

  it('lays out list-failed as rows and leaves parsed shapes to the lines', () => {
    const view = workflowStructuredView(
      t,
      'workflow_tools',
      { action: 'list-failed' },
      json([
        {
          runKey: 'r1',
          workspace: 'po',
          displayName: 'release',
          outcome: 'failed',
          failedJob: 'build',
          updatedAt: '2025-01-13T21:52:10.000Z',
        },
      ]),
    );
    expect(view?.headline).toBe('1 failed run');
    expect(view?.rows[0]).toEqual({
      key: 'po/r1',
      title: 'release',
      detail: `po/r1 · job build · ${formatToolTimestamp('2025-01-13T21:52:10.000Z')}`,
      chip: { label: 'failed', tone: 'red' },
    });
    expect(workflowChildToolTitle(t, 'workflow_spawn_child')).toBe('Spawn child');
    expect(workflowChildToolTitle(t, 'workflow_child_status')).toBe('Child status');
    expect(workflowChildToolTitle(t, 'workflow_children')).toBe('Child jobs');
    expect(workflowChildToolTitle(t, 'workflow_report_criteria')).toBe('Report criteria');
    expect(workflowChildToolTitle(t, 'workflow_review_artifacts')).toBe('Review artifacts');
    expect(workflowStructuredView(t, 'workflow_tools', { action: 'list-failed' }, json([]))?.headline).toBe(
      'No failed runs',
    );
    expect(
      workflowStructuredView(t, 'workflow_run', { action: 'status' }, json({ runKey: 'r', stage: 'running' })),
    ).toBeUndefined();
    expect(workflowStructuredView(t, 'launch_workflow', {}, text('Started x.'))).toBeUndefined();
  });

  it('translates generic display labels without changing payload keys or text', () => {
    const messages: Record<string, string> = {
      'workflow.result.title': '结果',
      'workflow.result.yes': '是',
      'workflow.result.items.many': '{count} 项',
    };
    const zh: typeof t = (key, fallback, vars) => formatMessage(messages[key] ?? fallback, vars);
    const result = json({ path: 'runs/build.yaml', dryRun: true, jobs: ['build', 'deploy'] });
    expect(workflowStructuredView(zh, 'workflow_tools', {}, result)).toMatchObject({
      headline: '结果',
      facts: [
        { label: 'path', value: 'runs/build.yaml' },
        { label: 'dryRun', value: '是' },
        { label: 'jobs', value: '2 项' },
      ],
    });
  });
});
