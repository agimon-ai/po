import { formatMessage } from '@agimon-ai/po-core/locale';
import { describe, expect, it } from 'vitest';

import {
  COLLAPSED_RESULT_LINES,
  intercomActivity,
  intercomCallSummary,
  intercomOutcome,
  intercomSender,
  resultLines,
  shapeResult,
  startSessionActivity,
  subagentActivity,
  subagentCallDetail,
  subagentResultView,
  subagentStateLabel,
  teamActionLabel,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/toolText';

describe('the subagent card text', () => {
  it('words the call detail per action the way the TUI does', () => {
    expect(subagentCallDetail({ action: 'agents' })).toBe('');
    expect(subagentCallDetail({ action: 'agents', name: 'reviewer' })).toBe('reviewer');
    expect(subagentCallDetail({ action: 'run', requests: [{ agent: 'a', task: 't' }] })).toBe('1 agent · a');
    expect(
      subagentCallDetail({
        action: 'run',
        requests: [
          { agent: 'a', task: 't' },
          { agent: 'b', task: 't' },
        ],
      }),
    ).toBe('2 agents · a, b');
    expect(subagentCallDetail({ action: 'run', requests: 'junk' })).toBe('0 agents');
    expect(subagentCallDetail({ action: 'status' })).toBe('fleet');
    expect(subagentCallDetail({ action: 'status', id: 'run-1' })).toBe('run');
    expect(subagentCallDetail({ action: 'steer', id: 'run-2' })).toBe('run-2');
    expect(subagentCallDetail({ action: 'stop', id: 'run-3' })).toBe('run-3');
    expect(subagentCallDetail({ action: 'unknown' })).toBe('');
  });

  it('drops trailing blank lines and treats empty output as no lines', () => {
    expect(resultLines('')).toEqual([]);
    expect(resultLines('a\nb\n\n  \n')).toEqual(['a', 'b']);
  });

  it('shows a tail while running, a collapsed head after, and the closing glyph', () => {
    const many = Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join('\n');
    const running = shapeResult(many, { expanded: false, isPartial: true, isError: false });
    expect(running.glyph).toBe('running');
    expect(running.lines).toHaveLength(COLLAPSED_RESULT_LINES);
    expect(running.lines[0]).toBe('line 9');

    const collapsed = shapeResult(many, { expanded: false, isPartial: false, isError: false });
    expect(collapsed).toMatchObject({ glyph: 'more', hidden: 8 });
    expect(collapsed.lines[0]).toBe('line 1');

    const expanded = shapeResult(many, { expanded: true, isPartial: false, isError: false });
    expect(expanded).toMatchObject({ glyph: 'none', hidden: 0 });
    expect(expanded.lines).toHaveLength(20);

    expect(shapeResult('boom', { expanded: false, isPartial: false, isError: true })).toMatchObject({
      lines: ['boom'],
      glyph: 'failed',
    });
    expect(shapeResult('', { expanded: false, isPartial: false, isError: false })).toMatchObject({ glyph: 'done' });
  });
});

describe('the subagent card result view', () => {
  it('rejects anything that is not a finished subagent result', () => {
    expect(subagentResultView(undefined)).toBeNull();
    expect(subagentResultView('Starting 2 subagents...')).toBeNull();
    expect(subagentResultView([{ runId: 'run-1' }])).toBeNull();
    // A task result, which the card must not try to draw as subagent rows.
    expect(subagentResultView({ action: 'list', tasks: [] })).toBeNull();
    // The partial update the run action streams before the spawn settles.
    expect(subagentResultView({ action: 'run', partial: true })).toBeNull();
  });

  it('lists the discovered agents', () => {
    expect(
      subagentResultView({
        agents: [
          { name: 'reviewer', source: 'project', description: 'Reviews a diff', runtime: 'pi' },
          { name: 'tester', source: 'user', description: 'Runs suites', runtime: 'pi' },
        ],
      }),
    ).toEqual({
      kind: 'agents',
      rows: [
        {
          key: 'reviewer-0',
          label: 'reviewer',
          seed: 'reviewer',
          detail: 'Reviews a diff',
          state: 'project',
          tone: 'idle',
        },
        { key: 'tester-1', label: 'tester', seed: 'tester', detail: 'Runs suites', state: 'user', tone: 'idle' },
      ],
      summary: '2 agents',
      tone: 'idle',
    });
    expect(subagentResultView({ agents: [] })).toMatchObject({ kind: 'agents', rows: [], summary: 'no agents' });
  });

  it('reports what a run started and what it did not, from either host shape', () => {
    const outcomes = [
      { agent: 'reviewer', task: 'review the diff', childIndex: 0, runId: 'run-1' },
      { agent: 'scout', task: 'map', childIndex: 1, error: 'no executable agent named scout' },
      { agent: 'writer', task: 'write', childIndex: 2 },
    ];
    const headless = subagentResultView({ outcomes });
    expect(headless).toMatchObject({ kind: 'run', summary: '1 started · 2 failed', tone: 'error' });
    expect(headless?.rows).toEqual([
      {
        key: 'run-1',
        runId: 'run-1',
        agent: 'reviewer',
        label: 'reviewer',
        seed: 'reviewer',
        avatar: 'running',
        detail: 'review the diff',
        state: 'started',
        tone: 'ok',
      },
      {
        key: 'scout-1',
        label: 'scout',
        seed: 'scout',
        avatar: 'failed',
        detail: 'no executable agent named scout',
        state: 'failed',
        tone: 'error',
      },
      {
        key: 'writer-2',
        label: 'writer',
        seed: 'writer',
        avatar: 'failed',
        detail: 'unknown error',
        state: 'failed',
        tone: 'error',
      },
    ]);
    // The Pi path nests the same plan under `spawn`.
    expect(subagentResultView({ spawn: { outcomes: [outcomes[0]] }, started: 1, failed: 0 })).toMatchObject({
      kind: 'run',
      summary: '1 started',
      tone: 'ok',
    });
  });

  it('labels a fleet row by who it is, never by run id', () => {
    const view = subagentResultView({
      runs: [
        { runId: 'run-1', identity: 'alan-reviewer-1', agent: 'po-reviewer', status: 'running' },
        { runId: 'run-2', identity: 'bea-developer-2', inline: true, agent: 'po-developer', status: 'running' },
        { runId: 'run-3', agent: 'legacy-run-without-identity', status: 'running' },
      ],
    });

    expect(view?.rows.map((row) => [row.label, row.seed, row.detail])).toEqual([
      ['Alan', 'alan-reviewer-1', 'po-reviewer'],
      ['Bea', 'bea-developer-2', 'po-developer'],
      ['legacy-run-without-identity', 'legacy-run-without-identity', ''],
    ]);
  });

  it('tones the fleet rows by run state, under either key', () => {
    const view = subagentResultView({
      runs: [
        { runId: 'run-1', agent: 'reviewer', status: 'running', currentTool: 'read' },
        { runId: 'run-2', agent: 'tester', status: 'failed', error: 'typecheck did not pass' },
        { runId: 'run-3', agent: 'writer', status: 'completed' },
        { runId: 'run-4', agent: 'scout', status: 'queued' },
        { runId: 'run-5', agent: 'scout' },
      ],
    });
    expect(view).toMatchObject({ kind: 'fleet', summary: '5 runs', tone: 'idle' });
    expect(view?.rows.map((row) => [row.label, row.state, row.tone, row.avatar, row.detail])).toEqual([
      ['reviewer', 'running', 'running', 'running', 'read'],
      ['tester', 'failed', 'error', 'failed', 'typecheck did not pass'],
      ['writer', 'completed', 'ok', 'done', ''],
      ['scout', 'queued', 'idle', 'waiting', ''],
      ['scout', 'starting', 'running', 'running', ''],
    ]);
    expect(subagentResultView({ fleet: [] })).toMatchObject({
      kind: 'fleet',
      summary: 'no runs',
    });
  });

  it('names one run and admits when it has no status yet', () => {
    expect(
      subagentResultView({
        runId: 'run-1',
        status: { runId: 'run-1', agent: 'reviewer', state: 'complete', summary: 'two defects filed' },
      }),
    ).toEqual({
      kind: 'status',
      rows: [
        {
          key: 'run-1',
          runId: 'run-1',
          agent: 'reviewer',
          label: 'reviewer',
          seed: 'reviewer',
          avatar: 'done',
          detail: 'two defects filed',
          state: 'complete',
          tone: 'ok',
        },
      ],
      summary: '',
      tone: 'ok',
    });
    expect(subagentResultView({ runId: 'run-1', status: undefined })).toMatchObject({
      kind: 'status',
      rows: [],
      summary: 'no status yet',
    });
  });

  it('confirms the control actions in one line', () => {
    expect(subagentResultView({ runId: 'run-1', control: { requestId: 'stop-1' } })).toEqual({
      kind: 'control',
      rows: [],
      summary: 'stop requested',
      tone: 'ok',
    });
    expect(
      subagentResultView({ runId: 'run-1', steer: { requestId: 's-1', state: 'delivered', message: 'accepted' } }),
    ).toMatchObject({ summary: 'steer delivered: accepted', tone: 'ok' });
    expect(subagentResultView({ runId: 'run-1', steer: { state: 'failed' } })).toMatchObject({
      summary: 'steer failed',
      tone: 'error',
    });
  });
});

describe('the intercom card text', () => {
  it('names the target and previews the message per action', () => {
    expect(intercomCallSummary({ action: 'members' })).toEqual({ action: 'members', target: '', message: '' });
    expect(intercomCallSummary({ action: 'pending' })).toEqual({ action: 'pending', target: '', message: '' });
    expect(intercomCallSummary({ action: 'send', to: 'main', message: 'done\nwith  it' })).toEqual({
      action: 'send',
      target: 'main',
      message: 'done with it',
    });
    expect(intercomCallSummary({ action: 'ask', to: 'w1', message: 'x'.repeat(100) }).message).toHaveLength(72);
    expect(intercomCallSummary({ action: 'reply', requestId: 'req-1', message: 'ok' })).toEqual({
      action: 'reply',
      target: 'req-1',
      message: 'ok',
    });
    expect(intercomCallSummary({})).toEqual({ action: '', target: '', message: '' });
  });

  it('uses the result recipient name for UUID sends, falling back to the original target for legacy results', () => {
    const args = { action: 'send', to: '8ecf239f-1e6c-49a9-809e-2c465978ca37', message: 'Ready' };
    expect(intercomCallSummary(args, { deliveryId: 'delivery-1', to: args.to, toName: 'mem' })).toEqual({
      action: 'send',
      target: 'mem',
      message: 'Ready',
    });
    for (const details of [undefined, null, { to: args.to }, { toName: '' }, { toName: ' ' }, { toName: 42 }]) {
      expect(intercomCallSummary(args, details).target).toBe(args.to);
    }
  });

  it('reads the outcome from the details the tool attaches', () => {
    expect(intercomOutcome(undefined)).toEqual({ outcome: 'none', who: '', reply: '' });
    expect(intercomOutcome({ delivered: true, to: 'main' })).toEqual({ outcome: 'delivered', who: 'main', reply: '' });
    expect(intercomOutcome({ state: 'queued', delivered: false, to: 'w1' })).toEqual({
      outcome: 'queued',
      who: 'w1',
      reply: '',
    });
    expect(intercomOutcome({ requestId: 'r', from: 'w1', reply: 'yes' })).toEqual({
      outcome: 'answered',
      who: 'w1',
      reply: 'yes',
    });
    expect(intercomOutcome({ requestId: 'r', to: 'main' })).toEqual({ outcome: 'replied', who: 'main', reply: '' });
    // The sender is its own detail, apart from an answered ask's `from` (who answered).
    expect(intercomSender({ requestId: 'r', from: 'w1', reply: 'yes', sender: 'main' })).toBe('main');
    expect(intercomSender({ from: 'w1' })).toBe('');
    expect(intercomSender(undefined)).toBe('');
    expect(intercomOutcome({ members: [] })).toEqual({ outcome: 'none', who: '', reply: '' });
  });
});

describe('the lines a call leaves in the conversation', () => {
  const settled = { isError: false, result: null } as const;

  it('surfaces outgoing intercom messages and keeps roster calls compact', () => {
    expect(
      intercomActivity({
        ...settled,
        args: { action: 'send', to: 'w1', message: 'ship it' },
        result: { content: [], details: { toName: 'Mira' } },
      }),
    ).toEqual(['→ Mira "ship it"']);
    expect(intercomActivity({ ...settled, args: { action: 'ask', to: 'w1', message: 'ready?' } })).toEqual([
      '→ w1 asks "ready?"',
    ]);
    expect(
      intercomActivity({
        ...settled,
        args: { action: 'reply', requestId: 'r', message: 'yes' },
        result: { content: [], details: { requestId: 'r', to: 'main' } },
      }),
    ).toEqual(['→ main "yes"']);
    expect(intercomActivity({ ...settled, args: { action: 'members' } })).toEqual([]);
    expect(intercomActivity({ ...settled, isError: true, args: { action: 'send', to: 'w1', message: 'x' } })).toEqual(
      [],
    );
  });

  it('surfaces each started subagent with its task and skips other actions', () => {
    expect(
      subagentActivity({
        ...settled,
        args: { action: 'run', requests: [{ agent: 'scout', task: 'map the fold' }, { agent: 'dev' }, {}] },
      }),
    ).toEqual(['Subagent scout: map the fold', 'Subagent dev']);
    expect(subagentActivity({ ...settled, args: { action: 'status' } })).toEqual([]);
  });

  it('surfaces a started session with its brief', () => {
    expect(startSessionActivity({ ...settled, args: { name: 'docs', brief: 'write the guide' } })).toEqual([
      'Started session docs: write the guide',
    ]);
    expect(startSessionActivity({ ...settled, args: {} })).toEqual([]);
  });
});

it('localizes visible summaries and actions without changing run identity, state or raw result lines', () => {
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    formatMessage(
      (
        {
          'team.count.startedFailed': '{started} 个已启动 · {failed} 个失败',
          'team.state.running': '运行中',
          'team.action.run': '运行',
          'team.activity.sessionBrief': '已启动会话 {name}：{brief}',
        } as Record<string, string>
      )[key] ?? fallback,
      vars,
    );
  const details = {
    outcomes: [
      { agent: 'reviewer', runId: 'raw-run-id', task: 'Original task' },
      { agent: 'writer', error: 'Raw error' },
    ],
  };
  const before = JSON.stringify(details);
  const view = subagentResultView(details, t)!;
  expect(view.summary).toBe('1 个已启动 · 1 个失败');
  expect(view.rows[0]).toMatchObject({
    key: 'raw-run-id',
    label: 'reviewer',
    state: 'started',
    detail: 'Original task',
  });
  expect(view.rows[1]!.detail).toBe('Raw error');
  expect(JSON.stringify(details)).toBe(before);
  expect(subagentStateLabel('running', t)).toBe('运行中');
  expect(teamActionLabel('run', t)).toBe('运行');
  expect(shapeResult('Raw result', { expanded: true, isPartial: false, isError: false }).lines).toEqual(['Raw result']);
  expect(
    startSessionActivity({ args: { name: 'Review', brief: 'Original brief' }, result: null, isError: false }, t),
  ).toEqual(['已启动会话 Review：Original brief']);
});
