import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { describe, expect, it, vi } from 'vitest';

import type { TrackedAsyncJob } from '../../src/services/asyncJobTracker';
import type { AwaitedInlineResult } from '../../src/services/awaitedInlineRun/type';
import type { NativeTeamRuntime, NativeTeamMemberSnapshot } from '../../src/services/nativeTeamChannel';
import { createTeamNamespace } from '../../src/services/teamNamespace';

function fixture(runInline?: (input: unknown, signal: AbortSignal) => Promise<AwaitedInlineResult>, portable = false) {
  const controller = new AbortController();
  const member: NativeTeamMemberSnapshot = {
    name: 'worker',
    role: 'subagent',
    task: { id: 'task-1', subject: 'Inspect' },
  };
  const job: TrackedAsyncJob = {
    runId: 'run-1',
    status: 'working',
    tokens: 123,
    cwd: '/private',
    sessionFile: '/session',
    transcriptPath: '/transcript',
    task: 'secret prompt',
  };
  const snapshot = vi.fn(() => ({ members: [member] }));
  const list = vi.fn(() => [job]);
  const assertAvailable = vi.fn();
  const namespace = createTeamNamespace(
    {
      sessionId: 'owner',
      channel: { snapshot } as unknown as NativeTeamRuntime,
      jobs: { list },
      assertAvailable,
      run: runInline,
    },
    portable,
  );
  const run: PoCodemodeRun = { sessionId: 'owner', caller: 'main', signal: controller.signal, onDispose: vi.fn() };
  const bound = namespace.bind(run) as {
    members(): NativeTeamMemberSnapshot[];
    runs(): TrackedAsyncJob[];
    run(input: unknown): Promise<AwaitedInlineResult>;
  };
  return { controller, member, job, snapshot, list, assertAvailable, namespace, run, bound };
}

it('projects asynchronous detached snapshots and inline delegation on JSON isolates', async () => {
  const { namespace, bound, controller } = fixture(async () => ({ status: 'completed', output: 'done' }), true);
  expect(namespace.declarations).toContain(
    "Steering interrupts the recipient's active turn and may disrupt its in-progress task. Use default queued delivery unless the work cannot safely wait.",
  );
  expect(namespace.portable).toBe(true);
  expect(namespace.sync).toBeUndefined();
  expect(namespace.declarations).toContain('runs(): Promise<TeamRun[]>');
  await expect(bound.members()).resolves.toMatchObject([{ name: 'worker' }]);
  await expect(bound.runs()).resolves.toMatchObject([{ runId: 'run-1' }]);
  await expect(bound.run({ task: 'inspect' })).resolves.toEqual({ status: 'completed', output: 'done' });
  controller.abort();
  await expect(bound.runs()).rejects.toThrow();
});
it.each(['main', 'child'] as const)('checks team discovery for %s', (caller) => {
  const { namespace, run } = fixture();
  assertCodemodeContract({
    namespace,
    run: { ...run, caller },
    examples: `
    const agents = await team.agents();
    agents[0].fallbackModels?.map(model => model.toUpperCase());
    agents[0].writeCapable; agents.text;
    if ('agent' in agents.details) agents.details.agent.tools;
    const started = (await team.start({requests: [{agent:'worker',task:'inspect'}]})).details;
    ('spawn' in started ? started.spawn : started).outcomes[0].runId;
    const status = (await team.status()).details;
    if ('runs' in status) status.runs[0].activityState;
    (await team.steer({id:'a',message:'go'})).details.steer.state;
    (await team.stop({id:'a'})).details.control.requestId;
    (await team.send({to:'a',message:'done',urgent:false})).details.sender;
    await team.ask({to:'a',message:'stop?',urgent:true});
    await team.reply({requestId:'id',message:'stop',urgent:true});
    const {requestId} = (await team.ask({to:'a',message:'ready?'})).details;
    (await team.reply({requestId,message:'yes'})).details.to;
    (await team.pending()).details.pending[0].from;
    // @ts-expect-error start needs a task for each request
    team.start({requests: [{agent:'worker'}]});
  `,
  });
});

describe('team namespace', () => {
  it('returns detached inline outcomes and turns rejected launches into error data', async () => {
    const outcome: AwaitedInlineResult = { runId: 'inline-1', status: 'completed', output: 'final text' };
    const start = vi.fn(async () => outcome);
    const f = fixture(start);
    const result = await f.bound.run({ systemPrompt: 'role', task: 'task' });
    result.output = 'mutated';
    expect(outcome.output).toBe('final text');
    start.mockRejectedValueOnce(new Error('launch failed'));
    await expect(f.bound.run({})).resolves.toEqual({ status: 'failed', output: '', error: 'launch failed' });
    await expect(fixture().bound.run({})).resolves.toMatchObject({
      status: 'failed',
      error: expect.stringContaining('unavailable'),
    });
  });

  it('disposal aborts owned calls and awaits their cleanup', async () => {
    let release!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signal: AbortSignal | undefined;
    const f = fixture(async (_input, owned) => {
      signal = owned;
      await cleanup;
      return { status: 'stopped', output: '' };
    });
    const pending = f.bound.run({ systemPrompt: 'role', task: 'task' });
    let disposed = false;
    const disposing = Promise.resolve((f.run.onDispose as ReturnType<typeof vi.fn>).mock.calls[0]![0]()).then(() => {
      disposed = true;
    });
    await Promise.resolve();
    expect(signal?.aborted).toBe(true);
    expect(disposed).toBe(false);
    release();
    await pending;
    await disposing;
    await expect(f.bound.run({})).resolves.toMatchObject({ status: 'stopped' });
  });

  it('rejects foreign sessions, exposes the session API with a null prototype and binds while unavailable', () => {
    const f = fixture();
    expect(() => f.namespace.bind({ ...f.run, sessionId: 'foreign' })).toThrow('another session');
    expect(Object.getPrototypeOf(f.bound)).toBeNull();
    expect(Object.keys(f.bound)).toEqual([
      'members',
      'runs',
      'run',
      'agents',
      'start',
      'status',
      'steer',
      'stop',
      'send',
      'ask',
      'reply',
      'pending',
    ]);
    f.assertAvailable.mockImplementation(() => {
      throw new Error('disposed');
    });
    expect(() => f.namespace.bind(f.run)).not.toThrow();
    expect(() => f.bound.members()).toThrow('disposed');
    expect(() => f.bound.runs()).toThrow('disposed');
  });

  it('lists members and runs as synchronous arrays without arguments', () => {
    const { namespace, bound, snapshot, list, member, job } = fixture();
    expect(namespace.declarations).toContain('members(): TeamMember[]');
    expect(namespace.declarations).toContain('runs(): TeamRun[]');
    expect(namespace.sync).toEqual(expect.arrayContaining(['members', 'runs']));
    snapshot.mockReturnValueOnce({ members: [] });
    list.mockReturnValueOnce([]);
    expect(bound.members().map((row) => row.name)).toEqual([]);
    expect(bound.runs().map((row) => row.runId)).toEqual([]);
    expect(bound.members().map((row) => row.name)).toEqual([member.name]);
    expect(bound.runs().map((row) => row.runId)).toEqual([job.runId]);
  });

  it('reads fresh detached members and explicitly projected jobs, without paths, capabilities or prompts', () => {
    const f = fixture();
    f.bound.members()[0]!.task!.subject = 'changed';
    f.bound.runs()[0]!.status = 'changed';
    expect(f.member.task!.subject).toBe('Inspect');
    expect(f.job.status).toBe('working');
    f.member.name = 'new name';
    f.job.status = 'completed';
    expect(f.bound.members()[0]!.name).toBe('new name');
    expect(f.bound.runs()).toEqual([{ runId: 'run-1', status: 'completed', tokens: 123 }]);
    expect(f.namespace.declarations).toContain('id: string');
    for (const dead of ['activityState', 'attentionReason', 'currentTool'])
      expect(f.namespace.declarations.split('interface TeamAgent')[0]).not.toContain(dead);
    expect(f.namespace).not.toHaveProperty('portable');
    expect(f.namespace).not.toHaveProperty('deny');
  });

  it('rejects bound methods after run disposal without requiring an abort', async () => {
    const f = fixture();
    await (f.run.onDispose as ReturnType<typeof vi.fn>).mock.calls[0]![0]();
    expect(() => f.bound.members()).toThrow('run is disposed');
    expect(() => f.bound.runs()).toThrow('run is disposed');
  });

  it.each(['members', 'runs'] as const)('checks cancellation before and after synchronous %s reads', (method) => {
    const f = fixture();
    f.controller.abort(new Error('cancelled'));
    expect(() => f.bound[method]()).toThrow('cancelled');
    expect(f.snapshot).not.toHaveBeenCalled();
    expect(f.list).not.toHaveBeenCalled();
    const next = fixture();
    const abort = () => {
      next.controller.abort(new Error('cancelled during read'));
    };
    if (method === 'members')
      next.snapshot.mockImplementation(() => {
        abort();
        return { members: [] };
      });
    else
      next.list.mockImplementation(() => {
        abort();
        return [];
      });
    expect(() => next.bound[method]()).toThrow('cancelled during read');
  });

  function toolFixture(caller: PoCodemodeRun['caller'], operationSignal?: AbortSignal) {
    const callTool = vi.fn(async (name: string, params: Record<string, unknown>, _operationId: string) =>
      params.message === 'boom'
        ? { content: [{ type: 'text' as const, text: 'Unknown run' }], isError: true }
        : { content: [{ type: 'text' as const, text: `${name} ok` }], details: { params } },
    );
    const namespace = createTeamNamespace({
      sessionId: 'owner',
      channel: {} as NativeTeamRuntime,
      jobs: { list: () => [] },
      assertAvailable: vi.fn(),
      callTool,
    });
    const bound = namespace.bind({
      sessionId: 'owner',
      caller,
      toolCallId: 'call-1',
      ...(operationSignal ? { operationSignal } : {}),
      signal: new AbortController().signal,
      onDispose: vi.fn(),
    }) as Record<string, (input?: unknown) => Promise<{ text: string; details?: unknown }>>;
    return { callTool, bound };
  }

  it('preserves foreground member attribution only for child admission', async () => {
    const { signal } = new AbortController();
    const { callTool, bound } = toolFixture('main', signal);
    await bound.start!({ requests: [{ agent: 'worker', task: 'x' }] });
    await bound.status!();
    const calls: readonly unknown[][] = callTool.mock.calls;
    expect(calls[0]?.[3]).toBe(signal);
    expect(calls[1]?.[3]).not.toBe(signal);
  });

  it('maps agents directly while preserving detached text and details for both hosts', async () => {
    const { callTool, bound } = toolFixture('main');
    const agent = { name: 'reviewer' };
    for (const details of [{ agents: [agent] }, { agent }, { agents: [] }]) {
      callTool.mockResolvedValueOnce({
        content: [{ type: 'text', text: 'catalog' }],
        details: { params: {}, ...details },
      });
      const result = (await bound.agents!()) as { name: string }[] & { text: string; details: unknown };
      const expected = details.agents ?? [agent];
      expect(result.map((row) => row.name)).toEqual(expected.map((row) => row.name));
      expect(result.text).toBe('catalog');
      expect(result.details).toMatchObject(details);
      expect(JSON.stringify(result)).toBe(JSON.stringify(expected));
      if (result.length) expect(result[0]).not.toBe(agent);
    }
  });
  it('forwards each tool member to its subagent or intercom action with a fresh operation id', async () => {
    const { callTool, bound } = toolFixture('main');
    await expect(bound.start!({ requests: [{ agent: 'worker', task: 'x' }] })).resolves.toEqual({
      text: 'subagent ok',
      details: { params: { requests: [{ agent: 'worker', task: 'x' }], action: 'run' } },
    });
    // Plan allows status, so extra input must never turn it into a mutation.
    await bound.status!({ id: 'run-1', action: 'stop' });
    expect(callTool.mock.calls.at(-1)?.[1]).toEqual({ id: 'run-1', action: 'status' });
    await bound.send!({ to: 'worker', message: 'done' });
    await bound.send!({ to: 'worker', message: 'done' });
    await bound.pending!();
    expect(callTool.mock.calls.map(([name, params, id]) => [name, params.action, id])).toEqual([
      ['subagent', 'run', 'call-1:team:1'],
      ['subagent', 'status', 'call-1:team:2'],
      ['intercom', 'send', 'call-1:team:3'],
      ['intercom', 'send', 'call-1:team:4'],
      ['intercom', 'pending', 'call-1:team:5'],
    ]);
    // The member names the action; a caller cannot switch it.
    await bound.stop!({ id: 'run-1', action: 'run' });
    expect(callTool.mock.calls.at(-1)?.[1]).toEqual({ id: 'run-1', action: 'stop' });
    await expect(bound.steer!({ id: 'run-1', message: 'boom' })).rejects.toThrow('Unknown run');
    await expect(bound.agents!('reviewer')).rejects.toThrow('one object argument');
  });

  it.each(['child', undefined] as const)('refuses %s callers before reaching the tool', async (caller) => {
    const { callTool, bound } = toolFixture(caller);
    await expect(bound.start!({ requests: [] })).rejects.toThrow('main agent only');
    await expect(bound.send!({ to: 'worker', message: 'x' })).rejects.toThrow('main agent only');
    expect(callTool).not.toHaveBeenCalled();
  });

  it.each(['child', undefined] as const)(
    'answers a %s caller of team.run with failure data, never a rejection',
    async (caller) => {
      const start = vi.fn(async (): Promise<AwaitedInlineResult> => ({ status: 'completed', output: 'x' }));
      const f = fixture(start);
      const bound = f.namespace.bind({ ...f.run, caller }) as typeof f.bound;
      await expect(bound.run({ systemPrompt: 'role', task: 'task' })).resolves.toEqual({
        status: 'failed',
        output: '',
        error: expect.stringContaining('main agent only'),
      });
      expect(start).not.toHaveBeenCalled();
      expect(bound.members()).toHaveLength(1);
      expect(bound.runs()).toHaveLength(1);
    },
  );

  it('declares resumeRunId on team.run and the fresh or fork context on team.start', () => {
    const { declarations } = fixture().namespace;
    expect(declarations).toContain('resumeRunId?: string');
    expect(declarations).toContain("context?: 'fresh' | 'fork'");
  });
});
