import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { describe, expect, it, vi } from 'vitest';

import { createStartSessionTool, startCoordinatedSession } from '../../src/services/coordinatorSessions';
import { createNetworkNamespace } from '../../src/services/networkNamespace';
import { createSessionsNamespace } from '../../src/services/sessionsNamespace';

function fixture(caller: unknown = 'main', withRead = true) {
  const controller = new AbortController();
  const startSession = vi.fn(async () => ({ sessionId: 'created', promptError: undefined as string | undefined }));
  const list = vi.fn(async () => [{ sessionId: 'peer' }]);
  const send = vi.fn(async () => ({ deliveryId: 'receipt' }));
  const read = vi.fn(async () => ({ status: 'idle' }));
  const options = {
    sessionId: 'owner',
    provenance: () => 'coordinator',
    coordination: () => ({ startSession }),
    operations: { list, send, ...(withRead ? { read } : {}) },
    assertAvailable: vi.fn(),
  };
  const namespace = createSessionsNamespace(options);
  const run: PoCodemodeRun = {
    sessionId: 'owner',
    caller: caller as PoCodemodeRun['caller'],
    signal: controller.signal,
    onDispose: vi.fn(),
    record: vi.fn(),
    toolCallId: 'call',
  };
  const bound = namespace.bind(run) as {
    list(): Promise<{ sessionId: string }[]>;
    read(input: unknown): Promise<unknown>;
    start(input: unknown): Promise<{ sessionId: string; promptError?: string }>;
  };
  const network = createNetworkNamespace(options).bind(run) as { send(input: unknown): Promise<unknown> };
  return { controller, options, namespace, run, bound, network, startSession, list, send, read };
}

describe('Voice discovery through Network', () => {
  it('returns detached targets only from the active Voice catalog, without fetching peers or granting messaging', async () => {
    const f = fixture();
    const row = { name: 'Design', target: 3, revision: 'r1', sessionId: 'private', handle: 'lease' };
    const catalog = { read: () => [row] };
    let active = false;
    const namespace = createNetworkNamespace({ ...f.options, voiceCatalog: () => (active ? catalog : undefined) });
    const network = namespace.bind(f.run) as { list(input?: unknown): Promise<(typeof row)[]> };
    expect(namespace.declarations).toContain('voice: true');
    expect(await network.list({ voice: true })).toEqual([]);
    active = true;
    const rows = await network.list({ voice: true });
    expect(rows).toEqual([{ name: 'Design', target: 3, revision: 'r1' }]);
    rows[0]!.name = 'changed';
    expect(row.name).toBe('Design');
    active = false;
    expect(await network.list({ voice: true })).toEqual([]);
    await expect(network.list({ voice: true, to: 'peer' })).rejects.toThrow('Expected');
    expect(f.list).not.toHaveBeenCalled();
    expect(f.send).not.toHaveBeenCalled();
    expect(await network.list()).toEqual([{ sessionId: 'peer' }]);
    expect(createNetworkNamespace(f.options).declarations).not.toContain('voice: true');
    const child = namespace.bind({ ...f.run, caller: 'child' as PoCodemodeRun['caller'] }) as typeof network;
    await expect(child.list({ voice: true })).rejects.toThrow('main agent');
    f.controller.abort(new Error('cancelled'));
    await expect(network.list({ voice: true })).rejects.toThrow('cancelled');
  });
});
describe('portable Session namespace', () => {
  it.each(['child', null, 'unknown'])('refuses %s callers before every host operation', async (caller) => {
    const f = fixture(caller === null ? undefined : caller);
    // Passing undefined as an argument uses the fixture default; explicitly remove it for this case.
    if (caller === null) delete (f.run as { caller?: string }).caller;
    for (const [method, input] of [
      ['list', undefined],
      ['read', { sessionId: 'peer' }],
      ['start', { name: 'task', brief: 'work' }],
    ] as const) {
      await expect((f.bound[method] as (input: unknown) => Promise<unknown>)(input)).rejects.toThrow('main agent');
    }
    await expect(f.network.send({ to: 'peer', text: 'hello' })).rejects.toThrow('main agent');
    for (const host of [f.startSession, f.list, f.send, f.read]) expect(host).not.toHaveBeenCalled();
  });

  it('refuses foreign sessions, disposed runs and cancelled runs without dispatch', async () => {
    const f = fixture();
    expect(() => f.namespace.bind({ ...f.run, sessionId: 'foreign' })).toThrow('another session');
    await (f.run.onDispose as ReturnType<typeof vi.fn>).mock.calls[0]![0]();
    await expect(f.bound.start({ name: 'task', brief: 'work' })).rejects.toThrow('disposed');
    await expect(f.bound.list()).rejects.toThrow('disposed');
    const cancelled = fixture();
    cancelled.controller.abort(new Error('cancelled'));
    await expect(cancelled.network.send({ to: 'peer', text: 'hello' })).rejects.toThrow('cancelled');
    expect(cancelled.send).not.toHaveBeenCalled();
    expect(f.startSession).not.toHaveBeenCalled();
  });

  it('returns detached JSON and exposes read only when the host supports it', async () => {
    const f = fixture();
    expect(f.namespace.portable).toBe(true);
    expect(Object.getPrototypeOf(f.bound)).toBeNull();
    const peers = await f.bound.list();
    peers[0]!.sessionId = 'changed';
    expect((await f.bound.list())[0]?.sessionId).toBe('peer');
    expect(f.bound).not.toHaveProperty('send');
    await expect(f.network.send({ to: ' peer ', text: ' hello ' })).resolves.toEqual({ deliveryId: 'receipt' });
    expect(f.send).toHaveBeenCalledWith('peer', 'hello', expect.any(AbortSignal));
    await expect(f.bound.read({ sessionId: 'peer' })).resolves.toEqual({ status: 'idle' });
    // Only the send is recorded; list and read are not.
    expect(f.run.record).toHaveBeenCalledOnce();
    expect(f.run.record).toHaveBeenCalledWith(expect.objectContaining({ name: 'network.send' }));
    const node = fixture('main', false);
    expect(node.bound).not.toHaveProperty('read');
    expect(node.namespace.declarations).not.toContain('read(input');
  });

  it('validates message and read inputs before dispatch', async () => {
    const f = fixture();
    for (const input of [null, [], {}, { to: 'peer', text: ' ' }, { to: 'peer', text: 'ok', caller: 'main' }])
      await expect(f.network.send(input)).rejects.toThrow();
    await expect(f.bound.read({ sessionId: 'peer', extra: true })).rejects.toThrow('Unknown');
    expect(f.send).not.toHaveBeenCalled();
    expect(f.read).not.toHaveBeenCalled();
  });

  it('accepts urgent only where the host has lanes', async () => {
    const f = fixture();
    await expect(f.network.send({ to: 'peer', text: 'now', urgent: true })).rejects.toThrow('Unknown');
    const lanes = createNetworkNamespace({ ...f.options, operations: { ...f.options.operations, lanes: true } });
    expect(lanes.declarations).toContain('urgent?: boolean');
    const network = lanes.bind(f.run) as { send(input: unknown): Promise<unknown> };
    await expect(network.send({ to: 'peer', text: 'now', urgent: 'yes' })).rejects.toThrow('boolean');
    expect(f.send).not.toHaveBeenCalled();
    await network.send({ to: 'peer', text: 'now', urgent: true });
    expect(f.send).toHaveBeenLastCalledWith('peer', 'now', expect.any(AbortSignal), { urgent: true });
    await network.send({ to: 'peer', text: 'later', urgent: false });
    expect(f.send).toHaveBeenLastCalledWith('peer', 'later', expect.any(AbortSignal));
  });

  it.each([false, true])('only exposes urgent questions and replies on lane hosts: %s', async (lanes) => {
    const f = fixture();
    const ask = vi.fn(async () => ({ requestId: 'q' }));
    const reply = vi.fn(async () => ({}));
    const ns = createNetworkNamespace({ ...f.options, operations: { ...f.options.operations, lanes, ask, reply } });
    const network = ns.bind(f.run) as Record<'ask' | 'reply', (input: unknown) => Promise<unknown>>;
    for (const method of ['ask', 'reply'] as const) {
      const input = method === 'ask' ? { to: 'peer', text: 'question' } : { requestId: 'q', text: 'answer' };
      await expect(network[method]({ ...input, urgent: 'true' })).rejects.toThrow(lanes ? 'boolean' : 'Unknown');
      await expect(network[method]({ ...input, lane: 'urgent' })).rejects.toThrow('Unknown');
      const call = network[method]({ ...input, urgent: true });
      if (!lanes) await expect(call).rejects.toThrow('Unknown');
      else {
        await call;
        expect(method === 'ask' ? ask : reply).toHaveBeenCalledWith(
          method === 'ask' ? 'peer' : 'q',
          input.text,
          expect.any(AbortSignal),
          { urgent: true },
        );
      }
    }
    expect(ns.declarations.match(/Steering interrupts/g)?.length ?? 0).toBe(lanes ? 3 : 0);
  });

  it('routes a terminal send to the parent report, and re-arms a messaged child', async () => {
    const f = fixture();
    await expect(f.network.send({ to: 'parent', text: 'x', terminal: true })).rejects.toThrow('Unknown');
    const report = vi.fn(async () => ({ duplicate: false }));
    const rearm = vi.fn();
    const child = createNetworkNamespace({ ...f.options, terminal: { parentSessionId: 'parent', report }, rearm });
    expect(child.declarations).toContain('terminal?: boolean');
    const network = child.bind(f.run) as { send(input: unknown): Promise<unknown> };
    await expect(network.send({ to: 'peer', text: 'x', terminal: true })).rejects.toThrow('parent session');
    await expect(network.send({ to: 'parent', text: 'x', outcome: 'done' })).rejects.toThrow('terminal');
    await expect(network.send({ to: 'parent', text: 'x', terminal: true, outcome: 'interrupted' })).rejects.toThrow(
      'outcome',
    );
    await expect(
      network.send({ to: 'parent', text: 'Need a token.', terminal: true, outcome: 'blocked' }),
    ).resolves.toEqual({
      to: 'parent',
      reported: true,
    });
    expect(report).toHaveBeenCalledWith('blocked', 'Need a token.');
    expect(f.send).not.toHaveBeenCalled();
    await network.send({ to: 'peer', text: 'more work' });
    expect(rearm).toHaveBeenCalledWith('peer');
    report.mockResolvedValueOnce(undefined as never);
    await network.send({ to: 'parent', text: 'fallback', terminal: true });
    expect(f.send).toHaveBeenLastCalledWith('parent', 'fallback', expect.any(AbortSignal));
  });

  it('records network send, ask and reply under their own names, failures included, and not reads', async () => {
    const f = fixture();
    const ask = vi.fn(async () => ({ requestId: 'r1' }));
    const reply = vi.fn(async () => ({ delivered: true }));
    const list = vi.fn(async () => []);
    const namespace = createNetworkNamespace({
      ...f.options,
      operations: { ...f.options.operations, ask, reply, list },
    });
    const network = namespace.bind(f.run) as Record<string, (input?: unknown) => Promise<unknown>>;

    await network.send!({ to: 'peer', text: 'hello' });
    await network.ask!({ to: 'peer', text: 'question' });
    await network.list!();
    await expect(network.reply!({ requestId: 'r1' })).rejects.toThrow();
    await network.reply!({ requestId: 'r1', text: 'answer' });

    const calls = (f.run.record as ReturnType<typeof vi.fn>).mock.calls.map(([call]) => call);
    expect(calls.map((call) => [call.name, call.tool, call.ok])).toEqual([
      ['network.send', 'network.send', true],
      ['network.ask', 'network.ask', true],
      ['network.reply', 'network.reply', false],
      ['network.reply', 'network.reply', true],
    ]);
    expect(calls[0]).toMatchObject({
      args: { to: 'peer', text: 'hello' },
      result: { details: { deliveryId: 'receipt' } },
    });
    expect(calls[1]).toMatchObject({ result: { details: { requestId: 'r1' } } });
  });

  it('preserves created IDs, prompt failures and records only start_session even after late cancellation', async () => {
    const f = fixture();
    f.startSession.mockImplementation(async () => {
      f.controller.abort(new Error('late cancellation'));
      return { sessionId: 'created', promptError: 'first prompt failed' };
    });
    await expect(f.bound.start({ name: 'task', brief: 'work' })).resolves.toEqual({
      sessionId: 'created',
      promptError: 'first prompt failed',
    });
    expect(f.run.record).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'sessions.start',
        tool: 'start_session',
        ok: true,
        result: expect.objectContaining({ details: { sessionId: 'created', promptError: 'first prompt failed' } }),
      }),
    );
    expect(f.startSession).toHaveBeenCalledTimes(1);
  });

  it('only admits strict remote starts through the live source gate and reconciles with the same ID', async () => {
    const f = fixture();
    const target = { hostId: 'host-b', networkId: 'n' };
    const input = { name: 'Task', brief: 'private brief', placement: { mode: 'host', target }, attemptId: 'a' };
    const reserveRemoteStart = vi.fn(async () => 'ws');
    const admit = vi.fn(
      async () =>
        ({
          state: 'registered',
          attemptId: 'a',
          generation: 1,
          ref: { kind: 'session', target: { ...target, sessionId: 's', workspaceId: 'ws' } },
        }) as const,
    );
    const started = vi.fn();
    const options = {
      ...f.options,
      started,
      coordination: () => ({ startSession: f.startSession, reserveRemoteStart }),
      remoteExecution: () => ({ admit }),
    };
    const bound = createSessionsNamespace(options).bind(f.run) as typeof f.bound;
    await expect(f.bound.start(input)).rejects.toThrow('unavailable');
    for (const patch of [
      { attemptId: undefined },
      { attemptId: 'a/b' },
      { brief: 'a'.repeat(4001) },
      { placement: { mode: 'host', target: { ...target, env: 'bad' } } },
      { placement: { mode: 'auto', target } },
      { parentSessionId: 'bad' },
    ])
      await expect(bound.start({ ...input, ...patch })).rejects.toThrow();
    expect(reserveRemoteStart).not.toHaveBeenCalled();
    admit.mockRejectedValueOnce(new Error('secret canary'));
    await expect(bound.start(input)).rejects.toThrow('same attemptId');
    await expect(bound.start(input)).resolves.toEqual({ sessionId: 'peer/host-b/s' });
    expect(admit).toHaveBeenLastCalledWith({ ...input, kind: 'session', workspaceId: 'ws' });
    expect(started).toHaveBeenCalledExactlyOnceWith('peer/host-b/s');
    expect(JSON.stringify(vi.mocked(f.run.record!).mock.calls)).not.toMatch(/private brief|secret canary/u);
    reserveRemoteStart.mockRejectedValueOnce(new Error('quota'));
    await expect(bound.start({ ...input, placement: { mode: 'auto' } })).rejects.toThrow('quota');
    expect(admit).toHaveBeenCalledTimes(2);
    expect(f.startSession).not.toHaveBeenCalled();
    await bound.start({ name: 'Task', brief: 'local', placement: { mode: 'local' } });
    expect(f.startSession).toHaveBeenCalledExactlyOnceWith({ name: 'Task', brief: 'local' });
  });

  it('checks live coordinator authority again after reserving and rejects unexpected auto receipts', async () => {
    const f = fixture();
    let live = true;
    const input = { name: 'Task', brief: 'brief', placement: { mode: 'auto' }, attemptId: 'b' };
    const reserveRemoteStart = vi.fn(async () => 'ws');
    const admit = vi.fn(
      async () =>
        ({
          state: 'registered',
          attemptId: 'b',
          generation: 1,
          ref: { kind: 'child', target: { hostId: 'host-b', networkId: 'n', workspaceId: 'ws', sessionId: 's' } },
        }) as const,
    );
    const options = {
      ...f.options,
      provenance: () => (live ? 'coordinator' : undefined),
      coordination: () => ({ startSession: f.startSession, reserveRemoteStart }),
      remoteExecution: () => ({ admit }),
    };
    await expect(startCoordinatedSession(options, input)).rejects.toThrow('Unexpected');
    reserveRemoteStart.mockImplementationOnce(async () => {
      live = false;
      return 'ws';
    });
    await expect(startCoordinatedSession(options, input)).rejects.toThrow('coordinator');
    expect(admit).toHaveBeenCalledExactlyOnceWith({ ...input, kind: 'session', workspaceId: 'ws' });
    expect(f.startSession).not.toHaveBeenCalled();
  });

  it('shares start validation and supports long inputs without Team or code mode', async () => {
    const f = fixture();
    const input = { name: 'n'.repeat(1000), brief: 'b'.repeat(100_001), workspaceId: 'w'.repeat(1000) };
    await expect(startCoordinatedSession(f.options, input)).resolves.toEqual({ sessionId: 'created' });
    // The host hears which session was started, so the coordinator counts as engaged with it.
    const started = vi.fn(async (_sessionId: string) => undefined);
    await startCoordinatedSession({ ...f.options, started }, input);
    expect(started).toHaveBeenCalledExactlyOnceWith('created');
    const tool = createStartSessionTool(f.options);
    expect(tool.mainAgentOnly).toBe(true);
    await expect(tool.execute('call', input, undefined, undefined, undefined as never)).resolves.toMatchObject({
      details: { sessionId: 'created' },
    });
    await expect(f.bound.start({ ...input, cwd: '/' })).rejects.toThrow('Unknown');
  });

  it('validates setStatus inputs, refuses subagents, and omits setStatus when publishStatus is absent', async () => {
    const f = fixture();
    // Without publishStatus: undeclared and unbound.
    expect(f.namespace.declarations).not.toContain('setStatus(');
    expect((f.bound as Record<string, unknown>).setStatus).toBeUndefined();

    const publishStatus = vi.fn(async (input: { text?: string; busy?: boolean } | undefined) => ({
      status:
        input === undefined
          ? null
          : {
              ...(input.text === undefined ? {} : { text: input.text }),
              ...(input.busy ? { busy: true as const } : {}),
              expiresAt: '2026-12-06T04:00:00.000Z',
            },
      persisted: true,
    }));
    const observeStatusSet = vi.fn();
    const withStatus = createSessionsNamespace({ ...f.options, publishStatus, observeStatusSet });
    expect(withStatus.declarations).toContain('setStatus(');

    const bound = withStatus.bind(f.run) as Record<string, (input?: unknown) => Promise<unknown>>;
    await expect(bound.setStatus!({ busy: true, text: 'Reviewing billing retries' })).resolves.toEqual({
      status: { busy: true, text: 'Reviewing billing retries', expiresAt: '2026-12-06T04:00:00.000Z' },
      persisted: true,
    });
    expect(observeStatusSet).toHaveBeenLastCalledWith({ busy: true, hasText: true, cleared: false });

    await expect(bound.setStatus!(null)).resolves.toEqual({ status: null, persisted: true });
    expect(observeStatusSet).toHaveBeenLastCalledWith({ busy: false, hasText: false, cleared: true });

    publishStatus.mockRejectedValueOnce(new Error('status write failed'));
    await expect(bound.setStatus!({ busy: true })).rejects.toThrow('status write failed');
    expect(observeStatusSet).toHaveBeenCalledTimes(2);

    // Input validation.
    await expect(bound.setStatus!({})).rejects.toThrow('Set busy: true');
    await expect(bound.setStatus!({ busy: false })).rejects.toThrow('Set busy: true');
    await expect(bound.setStatus!({ text: '   ' })).rejects.toThrow('Set busy: true');
    await expect(bound.setStatus!({ busy: true, extra: 1 })).rejects.toThrow('Unknown');
    await expect(bound.setStatus!({ busy: 'yes' })).rejects.toThrow('busy must be a boolean');
    await expect(bound.setStatus!({ text: 123 })).rejects.toThrow('text must be a string');

    // Subagent refusal.
    const subBound = withStatus.bind({ ...f.run, caller: 'child' }) as Record<
      string,
      (input?: unknown) => Promise<unknown>
    >;
    await expect(subBound.setStatus!({ busy: true })).rejects.toThrow('main agent');
  });
});
it('describes hosts without declaration overrides or outbound recovery', () => {
  const { namespace, run, options } = fixture();
  assertCodemodeContract({
    namespace,
    run,
    examples: `const peer = (await sessions.list())[0];
(await sessions.read({sessionId:peer.sessionId})).status?.toUpperCase();`,
  });
  assertCodemodeContract({
    namespace: createNetworkNamespace({
      ...options,
      operations: {
        ...options.operations,
        pending: async () => [],
        reply: async (requestId: string) => ({ requestId, deliveryId: 'receipt' }),
      },
    }),
    run,
    examples: `const to = (await network.list())[0].sessionId;
(await network.send({to,text:'hello'})).deliveryId?.toUpperCase();
const {requestId} = (await network.pending({direction:'inbound'}))[0];
(await network.reply({requestId,text:'ok'})).deliveryId?.toUpperCase();
// @ts-expect-error no outbound ledger
network.pending({direction:'outbound'});`,
  });
});

it('limits advisory machine probes to a live coordinator and rechecks the binding after the read', async () => {
  const f = fixture();
  const input = { kind: 'session', workspaceId: 'w', name: 'probe', brief: 'probe', placement: { mode: 'auto' } };
  const readiness = vi.fn(async () => [
    {
      target: { networkId: 'n', hostId: 'h', workspaceId: 'w' },
      state: 'ready' as const,
      observedAt: 10,
      expiresAt: 20,
      generation: 1,
      capabilities: [],
    },
  ]);
  const remote = { admit: vi.fn(), readiness };
  let mounted = true;
  const ns = createSessionsNamespace({ ...f.options, remoteExecution: () => (mounted ? remote : undefined) });
  const methods = ns.bind(f.run) as { machines(input: unknown): Promise<unknown> };
  await expect(methods.machines({ ...input, subject: 'other' })).rejects.toThrow();
  expect(readiness).not.toHaveBeenCalled();
  expect(await methods.machines(input)).toMatchObject([{ state: 'ready' }]);
  const pending = methods.machines(input);
  mounted = false;
  expect(await pending).toEqual([]);
  expect(remote.admit).not.toHaveBeenCalled();
});

describe('sessions.close', () => {
  const closeFixture = (caller: unknown = 'main') => {
    const f = fixture(caller);
    const close = vi.fn(async (sessionId: string) => ({ sessionId, closed: true }));
    const namespace = createSessionsNamespace({ ...f.options, operations: { ...f.options.operations, close } });
    const bound = namespace.bind(f.run) as { close(input: unknown): Promise<{ sessionId: string; closed: boolean }> };
    return { ...f, close, namespace, bound };
  };

  it('is declared and bound only when the host operations provide close', () => {
    const plain = fixture();
    expect(plain.namespace.declarations).not.toContain('close(input');
    expect(plain.bound).not.toHaveProperty('close');
    expect(plain.namespace.access?.members).not.toHaveProperty('close');
    const f = closeFixture();
    expect(f.namespace.declarations).toContain(
      'close(input: { sessionId: string }): Promise<{ sessionId: string; closed: boolean;',
    );
    expect(f.namespace.declarations).not.toMatch(/close\([^)]*\): Promise<unknown>/);
    expect(f.namespace.access?.members).toMatchObject({ close: { effect: 'write' } });
  });

  it.each(['child', 'unknown'])('refuses %s callers before dispatch', async (caller) => {
    const f = closeFixture(caller);
    await expect(f.bound.close({ sessionId: 'kid' })).rejects.toThrow('main agent');
    expect(f.close).not.toHaveBeenCalled();
  });

  it('forwards the trimmed session id and returns a detached result', async () => {
    const f = closeFixture();
    const result = await f.bound.close({ sessionId: ' kid ' });
    expect(result).toEqual({ sessionId: 'kid', closed: true });
    expect(f.close).toHaveBeenCalledWith('kid', expect.any(AbortSignal));
    await expect(f.bound.close({ sessionId: 'kid', force: true })).rejects.toThrow('Unknown');
    await expect(f.bound.close({})).rejects.toThrow('sessionId');
    expect(f.close).toHaveBeenCalledOnce();
  });
});
