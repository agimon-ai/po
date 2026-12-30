import { formatMessage } from '@agimon-ai/po-core/locale';
import { describe, expect, it } from 'vitest';

import {
  formatToolTimestamp,
  workflowActivity,
  workflowCallSummary,
  workflowResultLines,
  workflowStructuredView,
  workflowToolHeaderTarget,
  workflowToolName,
  workflowToolTitle,
} from '../src/extensions/workspaces/sessions/(frontend)/tool/_lib/workflowToolRender';

const t = (_key: string, english: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(english, vars);

const text = (value: string) => ({ content: [{ type: 'text', text: value }], details: undefined });
const json = (value: unknown) => text(JSON.stringify(value));
const done = { expanded: false, isError: false, isPartial: false };
const expanded = { ...done, expanded: true };
const texts = (lines: Array<{ text: string }>) => lines.map((entry) => entry.text);

describe('workflow tool call summaries', () => {
  it('names the action, target, and flags per tool', () => {
    expect(
      workflowCallSummary(t, 'list_workflows', { directory: '/wf', page: 2, pageSize: 5, filter: 'x', tags: ['a'] }),
    ).toEqual({ action: 'list', target: '/wf', metadata: ['page 2', '5/page', 'filtered', '1 tag'] });
    const deletion = workflowToolName('workflow_delete_definition');
    expect(workflowCallSummary(t, deletion, { source: 'org', key: 'release.workflow.yml' })).toEqual({
      action: 'delete',
      target: 'org:release.workflow.yml',
      metadata: [],
    });
    expect(workflowToolName('workflow_requirements')).toBe('workflow_requirements');
    expect(workflowCallSummary(t, 'workflow_requirements', { workflowPath: '/wf/release.workflow.yaml' })).toEqual({
      action: 'requirements',
      target: '/wf/release.workflow.yaml',
      metadata: [],
    });
    expect(
      workflowCallSummary(t, 'launch_workflow', {
        workflowPath: '/wf/release.workflow.yaml',
        workspace: 'ws',
        job: 'build',
        runner: 'local',
        dryRun: true,
        prompt: 'go',
        inputs: { a: 1, b: 2 },
        env: { X: '1' },
      }),
    ).toEqual({
      action: 'launch',
      target: '/wf/release.workflow.yaml',
      metadata: ['workspace ws', 'job build', 'runner local', 'dry run', 'with prompt', '2 inputs', '1 env'],
    });
    expect(
      workflowCallSummary(t, 'workflow_run', {
        action: 'stop',
        runKey: 'r1',
        workspace: 'ws',
        expectedRunId: 'g1',
        reason: 'user',
        dryRun: true,
        job: 'j',
        runner: 'x',
      }),
    ).toEqual({
      action: 'stop',
      target: 'ws/r1',
      metadata: ['generation checked', 'with reason', 'dry run', 'job override', 'runner override'],
    });
    expect(workflowCallSummary(t, 'scaffold_workflow', { path: 'build.yml', force: true })).toEqual({
      action: 'scaffold',
      target: 'build.yml',
      metadata: ['overwrite allowed'],
    });
    expect(workflowCallSummary(t, 'scaffold_workflow', { path: 'build.yml' }).metadata).toEqual([]);
    expect(
      texts(workflowResultLines(t, 'scaffold_workflow', {}, text('Created workflow skeleton: build.yml'), done)),
    ).toEqual(['Created workflow skeleton: build.yml']);
    expect(workflowCallSummary(t, 'workflow_run', {})).toEqual({ action: 'run', metadata: [] });
  });
});

describe('workflow tool result lines', () => {
  it('shows the tail while partial and the failure while errored', () => {
    const partial = workflowResultLines(
      t,
      'workflow_run',
      { action: 'status', runKey: 'r1' },
      text('a\nb\nc\nd\ne\nf'),
      {
        ...done,
        isPartial: true,
      },
    );
    expect(texts(partial)).toEqual(['◐ status · r1', '… 2 earlier', 'c', 'd', 'e', 'f']);
    expect(partial[0]?.tone).toBe('accent');

    const failed = workflowResultLines(t, 'launch_workflow', { workflowPath: '/wf/x.yaml' }, text(''), {
      ...done,
      isError: true,
    });
    expect(texts(failed)).toEqual(['✗ launch failed · /wf/x.yaml', 'Unknown workflow error']);
    const many = Array.from({ length: 10 }, (_, index) => `line ${index}`).join('\n');
    expect(texts(workflowResultLines(t, 'list_workflows', {}, text(many), { ...done, isError: true })).at(-1)).toBe(
      '… 2 more',
    );
  });

  it('lists the catalog, collapsing rows until expanded', () => {
    const workflows = Array.from({ length: 8 }, (_, index) => ({
      name: index === 0 ? '' : `wf${index}`,
      path: `/wf/wf${index}.workflow.yaml`,
      description: `does ${index}`,
      tags: ['t'],
    }));
    const payload = { workflows, tags: [{ tag: 't', count: 8 }], total: 8, page: 1, totalPages: 1, directory: '/wf' };
    const collapsed = texts(workflowResultLines(t, 'list_workflows', {}, json(payload), done));
    expect(collapsed[0]).toBe('✓ 8 workflows · page 1/1');
    expect(collapsed[1]).toBe('› wf0 · /wf/wf0.workflow.yaml');
    expect(collapsed).toHaveLength(8);
    expect(collapsed.at(-1)).toBe('… 2 more');

    const full = texts(workflowResultLines(t, 'list_workflows', {}, json(payload), expanded));
    expect(full).toContain('does 3');
    expect(full).toContain('available tags t (8)');
    expect(full).toContain('directory /wf');
    expect(full.at(-1)).toBe('page size 8');
    expect(texts(workflowResultLines(t, 'list_workflows', {}, json({ workflows: [] }), done))).toEqual([
      '○ 0 workflows · page 1/0',
    ]);
    // A non-catalog body falls back to the text.
    expect(texts(workflowResultLines(t, 'list_workflows', {}, text('plain'), done))).toEqual(['plain']);
    expect(texts(workflowResultLines(t, 'list_workflows', {}, null, done))).toEqual(['No workflow output.']);
  });

  it('summarises a launch from the text the tool returns', () => {
    const launched = text('Started Release in workspace ws.\nRun key: r9\nNext steps for the agent: poll');
    const lines = workflowResultLines(
      t,
      'launch_workflow',
      { job: 'b', runner: 'x', dryRun: true },
      launched,
      expanded,
    );
    expect(texts(lines)).toEqual([
      '◐ Release · ws/r9 · started',
      'job b · runner x · dry run',
      'Started Release in workspace ws.',
      'Run key: r9',
    ]);
    const outcomes: Array<[string, string]> = [
      ['Workflow completed successfully', '✓ x · /wf/x.workflow.yaml · completed'],
      ['Workflow skipped', '○ x · /wf/x.workflow.yaml · skipped'],
      ['no run was registered', '◐ x · /wf/x.workflow.yaml · starting · run key pending'],
      ['accepted', '◐ x · /wf/x.workflow.yaml · launch accepted'],
    ];
    for (const [body, heading] of outcomes) {
      expect(
        texts(workflowResultLines(t, 'launch_workflow', { workflowPath: '/wf/x.workflow.yaml' }, text(body), done))[0],
      ).toBe(heading);
    }
  });

  it('renders a status record with its state, activity, and detail rows', () => {
    const record = {
      runKey: 'r1',
      workspace: 'ws',
      displayName: 'Release',
      stage: 'running',
      position: { job: 'build', step: 'compile' },
      jobs: [{ name: 'build', phase: 'job', status: 'running', steps: [{ name: 'compile', status: 'running' }] }],
      runner: 'local',
      dryRun: true,
      exitCode: 0,
      startedAt: '2026-08-24T10:00:00.000Z',
      workflowPath: '/wf/r.yaml',
      workflowId: 'wid',
      runId: 'rid',
      launcher: { type: 'pi', sessionName: 's1' },
      job: 'build',
      outcome: 'pending',
      finishedAt: '2026-08-24T11:00:00.000Z',
      pid: 42,
      activeRepairId: 'rep',
      worktreeBranch: 'fix',
    };
    const collapsed = texts(workflowResultLines(t, 'workflow_run', { action: 'status' }, json(record), done));
    expect(collapsed).toEqual([
      'Status retrieved · Release · workflow: running',
      '[build] compile',
      `runner local · dry run · exit 0 · started ${formatToolTimestamp('2026-08-24T10:00:00.000Z')}`,
    ]);
    const full = texts(workflowResultLines(t, 'workflow_run', { action: 'status' }, json(record), expanded));
    expect(full).toContain('workspace ws');
    expect(full).toContain('runKey r1');
    expect(full).toContain('job build · running');
    expect(full).toContain('step compile · running');
    expect(full).toContain('launcher pi s1');
    expect(full).toContain(`finished ${formatToolTimestamp('2026-08-24T11:00:00.000Z')}`);
    expect(full).toContain('repair #rep');
    expect(full).toContain('worktree fix');
    expect(full).toContain('pid 42');

    const states: Array<[Record<string, unknown>, string]> = [
      [{ outcome: 'interrupted' }, 'Status retrieved · r · workflow: interrupted'],
      [{ stage: 'error' }, 'Status retrieved · r · workflow: failed'],
      [{ stage: 'completed', outcome: 'skipped' }, 'Status retrieved · r · workflow: skipped'],
      [{ stage: 'completed' }, 'Status retrieved · r · workflow: completed'],
      [{ executionState: 'paused' }, 'Status retrieved · r · workflow: paused'],
      [{ executionState: 'pause_requested' }, 'Status retrieved · r · workflow: pause requested'],
      [{ executionState: 'resume_requested' }, 'Status retrieved · r · workflow: resume requested'],
      [{ stage: 'queued' }, 'Status retrieved · r · workflow: queued'],
    ];
    for (const [overrides, heading] of states) {
      const lines = workflowResultLines(
        t,
        'workflow_run',
        { action: 'status' },
        json({ runKey: 'r', stage: 'running', errorMessage: 'boom', staleReason: 'old', ...overrides }),
        done,
      );
      expect(texts(lines)[0]).toBe(heading);
      expect(texts(lines)).toContain('error boom');
      expect(texts(lines)).toContain('stale old');
    }
    const legacy = texts(
      workflowResultLines(
        t,
        'workflow_run',
        { action: 'status' },
        json({
          runKey: 'old',
          stage: 'running',
          executionCursor: { job: 'legacy', stepName: 'step' },
        }),
        done,
      ),
    );
    expect(legacy).toContain('[legacy] step');
    const idle = texts(
      workflowResultLines(t, 'workflow_run', { action: 'status' }, json({ runKey: 'idle', stage: 'running' }), done),
    );
    expect(idle).not.toContain('[workflow] running');
    const lookup = texts(
      workflowResultLines(
        t,
        'workflow_run',
        { action: 'status', runKey: 'missing' },
        json({
          error: 'No matching workflow run was found in this session.',
        }),
        { ...done, isError: true },
      ),
    );
    expect(lookup[0]).toBe('✗ Status lookup failed · missing');
    // A status body without a run record falls back to the text.
    expect(texts(workflowResultLines(t, 'workflow_run', { action: 'status' }, json({ other: 1 }), done))).toEqual([
      '{"other":1}',
    ]);
    expect(texts(workflowResultLines(t, 'workflow_run', { action: 'status' }, text('not json'), done))).toEqual([
      'not json',
    ]);
  });

  it('describes control, recovery, and simple actions', () => {
    const control = workflowResultLines(
      t,
      'workflow_run',
      { action: 'pause', runKey: 'r1' },
      json({ workspace: 'ws', request: { requestedAt: '2026-08-24T10:00:00.000Z' } }),
      expanded,
    );
    expect(texts(control)).toEqual([
      '◐ pause requested · ws/r1',
      `requested ${formatToolTimestamp('2026-08-24T10:00:00.000Z')}`,
      'verify the transition with workflow_run status',
    ]);
    expect(texts(workflowResultLines(t, 'workflow_run', { action: 'stop' }, json({ runKey: 'k' }), done))).toEqual([
      '◐ stop requested · k',
    ]);

    const evidence = text(
      ['--- run.json ---', JSON.stringify({ runKey: 'r1', stage: 'error' }), '--- issue.md ---', 'it broke', ''].join(
        '\n',
      ),
    );
    const recovery = workflowResultLines(
      t,
      'workflow_run',
      { action: 'recovery-evidence', runKey: 'r1' },
      evidence,
      expanded,
    );
    expect(texts(recovery)).toEqual([
      'Status retrieved · r1 · workflow: failed',
      'workspace unknown',
      'runKey r1',
      'evidence issue.md',
      'issue.md',
      'it broke',
    ]);
    expect(
      texts(
        workflowResultLines(t, 'workflow_tools', { action: 'recovery-evidence', runKey: 'r1' }, evidence, expanded),
      ),
    ).toEqual(texts(recovery));
    expect(
      texts(
        workflowResultLines(t, 'workflow_tools', { action: 'recovery-evidence', runKey: 'r1' }, text('nothing'), done),
      ),
    ).toEqual(['✓ recovery evidence · r1', 'no durable evidence files recorded']);
    const tail = workflowResultLines(
      t,
      'workflow_run',
      { action: 'tail', runKey: 'r1' },
      text('Workflow: Release\nStage: running\nRaw output hidden'),
      done,
    );
    expect(texts(tail)).toEqual(['✓ launcher output checked · r1', 'Workflow: Release', 'Stage: running']);
    expect(
      texts(workflowResultLines(t, 'workflow_tools', { action: 'recover', dryRun: true }, text('ok'), expanded)),
    ).toEqual(['◐ recovery dry run finished · workflow', 'ok']);
    expect(
      texts(workflowResultLines(t, 'workflow_tools', { action: 'recover', runKey: 'r1' }, text('Started'), done)),
    ).toEqual(['◐ recovery accepted · r1']);
    expect(texts(workflowResultLines(t, 'workflow_run', { action: 'follow' }, text(''), done))).toEqual([
      '✓ following output · workflow',
    ]);
    expect(texts(workflowResultLines(t, 'workflow_run', { action: 'open' }, text(''), done))).toEqual([
      '✓ launcher opened · workflow',
    ]);
    expect(texts(workflowResultLines(t, 'workflow_run', { action: 'mystery' }, text('a\nb'), done))).toEqual([
      'a',
      'b',
    ]);
  });

  it('localizes the catalog and status around unmodified workflow data', () => {
    const messages: Record<string, string> = {
      'workflow.catalog.summary.one': '{glyph} {count} 个工作流 · 第 {page}/{pages} 页',
      'workflow.status.retrieved': '已获取状态 · {name} · 工作流：{status}',
      'workflow.status.paused': '已暂停',
      'workflow.status.error': '错误：{reason}',
    };
    const zh: typeof t = (key, fallback, vars) => formatMessage(messages[key] ?? fallback, vars);
    const item = { name: 'release', path: '/wf/release.yaml', description: 'Release notes' };
    const catalog = texts(workflowResultLines(zh, 'list_workflows', {}, json({ workflows: [item] }), expanded));
    expect(catalog.slice(0, 3)).toEqual(['✓ 1 个工作流 · 第 1/1 页', '› release · /wf/release.yaml', 'Release notes']);
    const record = json({
      runKey: 'release-01',
      displayName: 'release',
      stage: 'running',
      executionState: 'paused',
      errorMessage: 'Runner output',
    });
    const status = workflowResultLines(zh, 'workflow_run', { action: 'status' }, record, done);
    expect(status[0]).toMatchObject({ text: '已获取状态 · release · 工作流：已暂停', tone: 'warning' });
    expect(texts(status)).toContain('错误：Runner output');
    expect(texts(status)).not.toContain('runKey release-01');
    const statusExpanded = workflowResultLines(zh, 'workflow_run', { action: 'status' }, record, expanded);
    expect(texts(statusExpanded)).toContain('runKey release-01');
  });

  it('produces human-readable titles and compact targets instead of raw snake_case and full paths', () => {
    expect(workflowToolTitle(t, 'launch_workflow', {})).toBe('Launch workflow');
    expect(workflowToolTitle(t, 'list_workflows', {})).toBe('List workflows');
    expect(workflowToolTitle(t, 'workflow_delete_definition', {})).toBe('Delete workflow');
    expect(workflowToolTitle(t, 'workflow_run', { action: 'status' })).toBe('Workflow status');
    expect(workflowToolTitle(t, 'workflow_run', { action: 'stop' })).toBe('Stop workflow');
    expect(workflowToolTitle(t, 'workflow_run', { action: 'pause' })).toBe('Pause workflow');
    expect(workflowToolTitle(t, 'workflow_run', { action: 'resume' })).toBe('Resume workflow');
    expect(workflowToolHeaderTarget('launch_workflow', { workflowPath: '/wf/release.workflow.yaml' })).toBe('release');
    expect(workflowToolHeaderTarget('workflow_run', { workspace: 'ws', runKey: 'r1' })).toBe('r1');
    expect(formatToolTimestamp('not-a-date')).toBe('not-a-date');
  });

  it('translates a control request without changing its target or tone', () => {
    const messages: Record<string, string> = {
      'workflow.call.pause': '暂停',
      'workflow.control.requested': '◐ 已请求{action} · {scope}',
    };
    const zh: typeof t = (key, fallback, vars) => formatMessage(messages[key] ?? fallback, vars);
    const request = workflowResultLines(
      zh,
      'workflow_run',
      { action: 'pause', runKey: 'r1' },
      json({ workspace: 'ws' }),
      done,
    );
    expect(request).toEqual([{ text: '◐ 已请求暂停 · ws/r1', tone: 'warning', bold: true }]);
  });
});

describe('workflow lines in the conversation', () => {
  const call = (toolName: string, extra: Record<string, unknown> = {}) =>
    workflowActivity(t, {
      toolName,
      args: { workflowPath: '/wf/ship.workflow.yaml' },
      result: null,
      running: false,
      isError: false,
      ...extra,
    });

  it('announces a launch and its state, and leaves other workflow calls compact', () => {
    expect(call('launch_workflow', { running: true })).toEqual(['Launching workflow ship']);
    expect(call('launch_workflow', { result: text('Workflow completed successfully') })).toEqual([
      'Workflow ship: completed',
    ]);
    expect(call('list_workflows')).toEqual([]);
    expect(call('launch_workflow', { isError: true })).toEqual([]);
  });

  it('localizes launch presentation without changing paths, IDs or the plain-text result', () => {
    const messages: Record<string, string> = {
      'workflow.call.launch': '启动',
      'workflow.call.workspace': '工作区 {workspace}',
      'workflow.launch.activitySettled': '工作流 {name}：{status}',
      'workflow.child.state.completed': '已完成',
    };
    const zh: typeof t = (key, fallback, vars) => formatMessage(messages[key] ?? fallback, vars);
    const args = { workflowPath: '/wf/ship.workflow.yaml', workspace: 'ws' };
    const body = 'Started ship in workspace ws.\nRun key: ship-1\nWorkflow completed successfully';
    const result = text(body);
    expect(workflowCallSummary(zh, 'launch_workflow', args)).toEqual({
      action: '启动',
      target: args.workflowPath,
      metadata: ['工作区 ws'],
    });
    expect(workflowActivity(zh, { toolName: 'launch_workflow', args, result, running: false, isError: false })).toEqual(
      ['工作流 ship：已完成'],
    );
    expect(texts(workflowResultLines(zh, 'launch_workflow', args, result, expanded))).toEqual([
      '✓ ship · ws/ship-1 · 已完成',
      ...body.split('\n'),
    ]);
  });

  it('renders workflow_run steer cards cleanly with compact and expanded output', () => {
    const args = { action: 'steer', runKey: 'ship-1', workspace: 'ws', expectedRunId: 'gen-1', message: 'check tests' };
    const result = json({ delivered: true, runId: 'gen-1', stepSessionId: 'step-1', step: 'implement' });
    expect(workflowToolTitle(t, 'workflow_run', args)).toBe('Steer step');
    expect(workflowCallSummary(t, 'workflow_run', args)).toEqual({
      action: 'steer',
      target: 'ws/ship-1',
      metadata: ['generation checked'],
    });
    expect(texts(workflowResultLines(t, 'workflow_run', args, result, done))).toEqual([
      '✓ steer delivered · ws/ship-1 · implement',
    ]);
    expect(texts(workflowResultLines(t, 'workflow_run', args, result, expanded))).toEqual([
      '✓ steer delivered · ws/ship-1 · implement',
      'check tests',
    ]);
    expect(workflowStructuredView(t, 'workflow_run', args, result)).toBeUndefined();
  });
});
