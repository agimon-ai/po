import { defineHostStore, defineSessionStore, type WebPluginRuntime } from '@agimon-ai/po-core/web';
import { expect, it, vi } from 'vitest';

import { createEnvironmentSession } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/environmentSwitch';
import type { EnvironmentSwitchRequest } from '../../src/types/environmentSettings';

const dev = { id: 'dev', key: 'dev', label: 'Development' };
const work = { id: 'work', key: 'work', label: 'Work' };
function setup() {
  const state = createEnvironmentSession(defineHostStore, defineSessionStore);
  const invoke = vi.fn<WebPluginRuntime['invokeServerMethod']>();
  let reconnect = () => {};
  const stop = state.startEnvironmentRuntime({
    invokeServerMethod: invoke,
    localSessionId: (id) => id.slice(5),
    onHubConnected(listener) {
      reconnect = listener;
      return () => {};
    },
  });
  function publish(id: string, generation = 1, pinned = false) {
    state.environmentChannel.apply(id, {
      profiles: [dev, work],
      active: dev,
      default: dev,
      generation,
      source: pinned ? 'session' : 'default',
    });
  }
  for (const id of ['host/a', 'host/b']) publish(id);
  return {
    ...state,
    invoke,
    reconnect,
    publish,
    stop,
    attempt: (id = 'host/a') => state.attempts.select(state.attempts.store.state, id),
  };
}
it('rechecks the runtime after busy without reopening or receiving a new snapshot', async () => {
  const s = setup();
  s.invoke
    .mockImplementationOnce(async ({ input }) => ({ ...(input as object), ok: false, error: 'busy' }))
    .mockImplementationOnce(async ({ input }) => ({ ...(input as object), ok: true, generation: 2 }));
  await s.pick('host/a', 'work', 1, true);
  expect(s.attempt()?.phase).toBe('busy');
  await s.pick('host/a', 'work', 1, true);
  expect(s.attempt()?.phase).toBe('done');
  s.stop();
});

it('pins even the host selection and undoes with a fresh request at the confirmed generation', async () => {
  const s = setup();
  s.invoke.mockImplementation(async ({ input }) => {
    const request = input as EnvironmentSwitchRequest;
    return { ...request, ok: true, generation: request.expectedGeneration + 1 };
  });
  await s.pick('host/a', 'dev', 1, true);
  const first = s.attempt();
  expect(first).toMatchObject({ previous: null, phase: 'done', generation: 2 });
  s.publish('host/a', 2, true);
  s.publish('host/a', 1);
  await s.pick('host/a', null, 1, true);
  await s.pick('host/a', null, 2, true);
  expect(s.invoke).toHaveBeenCalledTimes(2);
  expect(s.invoke).toHaveBeenLastCalledWith({
    service: 'environment',
    method: 'switch',
    mount: { scope: 'session', sessionId: 'host/a' },
    input: { sessionId: 'a', profileId: null, expectedGeneration: 2, requestId: expect.any(String) },
  });
  expect(s.attempt()?.request.requestId).not.toBe(first?.request.requestId);
});
it('keeps uncertain writes isolated after close, channel drop and reconnect, without replay', async () => {
  const s = setup();
  s.invoke
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ sessionId: 'b', ok: true, generation: 2 });
  await s.pick('host/a', 'work', 1, true);
  expect(s.attempt()?.phase).toBe('unknown');
  s.dismiss('host/a');
  await s.pick('host/a', 'dev', 1, true);
  expect(s.invoke).toHaveBeenCalledTimes(2);
  s.environmentSession.drop('host/a');
  s.invoke.mockImplementationOnce(async ({ input }) => ({ ...(input as object), ok: false, error: 'busy' }));
  await s.pick('host/b', 'work', 1, true);
  expect(s.attempt('host/b')?.phase).toBe('busy');
  s.invoke.mockImplementationOnce(async ({ input }) => ({
    ...(input as object),
    ok: true,
    profileId: 'work',
    generation: 3,
  }));
  s.reconnect();
  await vi.waitFor(() => expect(s.attempt()?.phase).toBe('done'));
  expect(s.invoke.mock.calls.map(([call]) => call.method)).toEqual(['switch', 'readSwitch', 'switch', 'readSwitch']);
  expect(s.invoke.mock.calls[3][0].input).toEqual({ sessionId: 'a', requestId: s.attempt()?.request.requestId });
});
it('requires a correlated negative read before retry and denies observers and duplicate submits', async () => {
  const s = setup();
  await s.pick('host/a', 'work', 1, false);
  expect(s.invoke).not.toHaveBeenCalled();
  s.invoke
    .mockImplementationOnce(async ({ input }) => ({ ...(input as object), ok: false, error: 'unavailable' }))
    .mockImplementationOnce(async ({ input }) => ({ ...(input as object), ok: false, error: 'pending' }));
  await Promise.all([s.pick('host/a', 'work', 1, true), s.pick('host/a', 'dev', 1, true)]);
  expect(s.attempt()?.phase).toBe('unknown');
  s.invoke.mockImplementationOnce(async ({ input }) => ({ ...(input as object), ok: false, error: 'notFound' }));
  await s.check('host/a');
  expect(s.attempt()?.phase).toBe('retry');
  expect(s.invoke).toHaveBeenCalledTimes(3);
  s.stop();
  expect(s.attempt()).toBeUndefined();
});
it('mounts a single menu and overlay with and without the focused session contributions', async () => {
  const { poWeb, poNative } = await import('../../package.json');
  for (const focused of [false, true]) {
    const fills = poWeb.brain.fills.filter((fill) => focused || fill.scope === 'host');
    for (const slot of ['session-menu', 'overlay']) expect(fills.filter((fill) => fill.slot === slot)).toHaveLength(1);
  }
  expect(poNative.brain.fills.filter((fill) => fill.slot === 'session-menu' && fill.scope === 'host')).toHaveLength(1);
  expect(poNative.brain.fills.some((fill) => fill.slot === 'session-header-actions')).toBe(false);
});
it('routes a lost reply read to the original qualified mount after another session becomes active', async () => {
  const s = createEnvironmentSession(defineHostStore, defineSessionStore);
  const first = '12345678-1234-1234-1234-123456789012/a';
  let reject!: (error: Error) => void;
  const invoke = vi
    .fn<WebPluginRuntime['invokeServerMethod']>()
    .mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          reject = fail;
        }),
    )
    .mockImplementationOnce(async ({ input }) => ({
      ...(input as object),
      ok: true,
      generation: 2,
      profileId: 'work',
    }));
  s.startEnvironmentRuntime({ invokeServerMethod: invoke, onHubConnected: () => () => {} });
  const snapshot = { profiles: [dev, work], active: dev, source: 'default', generation: 1 };
  s.environmentChannel.apply(first, snapshot);
  const pending = s.pick(first, 'work', 1, true);
  s.environmentChannel.apply('a', snapshot);
  s.environmentSession.drop(first);
  reject(new Error('disconnected'));
  await pending;
  expect(invoke.mock.calls.map(([call]) => call.mount)).toEqual(Array(2).fill({ scope: 'session', sessionId: first }));
  expect(invoke.mock.calls[1][0]).toMatchObject({ method: 'readSwitch', input: { sessionId: 'a' } });
  expect(s.attempts.store.state[first]?.phase).toBe('done');
  expect(s.attempts.store.state.a).toBeUndefined();
});

it('recovers only the admitted host and session after teardown without replay or rolling back a later device switch', async () => {
  let saved: string | null = null;
  const storage = {
    read: () => saved,
    write: (text: string) => {
      saved = text;
    },
  };
  const id = '12345678-1234-1234-1234-123456789012/a';
  const snapshot = { recoveryScope: 'one', profiles: [dev, work], active: dev, source: 'default', generation: 1 };
  const first = createEnvironmentSession(defineHostStore, defineSessionStore);
  let reject!: () => void;
  const invoke = vi.fn<WebPluginRuntime['invokeServerMethod']>().mockImplementationOnce(
    () =>
      new Promise((_, fail) => {
        reject = () => fail(new Error('offline'));
      }),
  );
  const runtime = { environmentSwitchRecovery: storage, invokeServerMethod: invoke, onHubConnected: () => () => {} };
  const stop = first.startEnvironmentRuntime(runtime);
  first.environmentChannel.apply(id, snapshot);
  const pending = first.pick(id, 'work', 1, true);
  const requestId = first.attempts.store.state[id]?.request.requestId;
  expect(JSON.parse(storage.read()!)).toEqual([
    {
      id,
      recoveryScope: 'one',
      sessionId: 'a',
      requestId,
      expectedGeneration: 1,
      profileId: 'work',
      previous: null,
      created: expect.any(Number),
    },
  ]);
  stop();
  reject();
  await pending;
  const next = createEnvironmentSession(defineHostStore, defineSessionStore);
  next.startEnvironmentRuntime(runtime);
  const latest = { ...snapshot, generation: 3 };
  next.environmentChannel.apply('a', latest);
  next.environmentChannel.apply(id, { ...latest, recoveryScope: 'two' });
  expect(invoke).toHaveBeenCalledTimes(1);
  invoke.mockResolvedValueOnce({ sessionId: 'a', requestId, ok: true, generation: 2, profileId: 'work' });
  next.environmentChannel.apply(id, latest);
  await vi.waitFor(() => expect(next.attempts.store.state[id]).toMatchObject({ phase: 'done', generation: 2 }));
  expect(next.environmentSession.store.state[id]?.generation).toBe(3);
  expect(invoke.mock.calls.map(([call]) => call.method)).toEqual(['switch', 'readSwitch']);
  expect(invoke.mock.calls[1][0]).toMatchObject({
    mount: { scope: 'session', sessionId: id },
    input: { sessionId: 'a', requestId },
  });
  expect(storage.read()).toBe('[]');
});

it('ignores malformed, expired and mismatched records and only offers retry after a correlated negative read', async () => {
  const row = {
    id: 'host/a',
    recoveryScope: 'one',
    sessionId: 'a',
    requestId: 'x-y-z',
    expectedGeneration: 1,
    profileId: null,
    previous: 'work',
    created: Date.now(),
  };
  for (const value of [
    '{',
    JSON.stringify([{ ...row, created: 0 }]),
    JSON.stringify([{ ...row, sessionId: 'b' }]),
    JSON.stringify([row]),
  ]) {
    const state = createEnvironmentSession(defineHostStore, defineSessionStore);
    const invoke = vi
      .fn<WebPluginRuntime['invokeServerMethod']>()
      .mockResolvedValue({ sessionId: 'a', requestId: row.requestId, ok: false, error: 'notFound' });
    state.startEnvironmentRuntime({
      environmentSwitchRecovery: {
        read: () => value,
        write: () => {
          throw new Error('locked');
        },
      },
      localSessionId: (id) => id.slice(5),
      invokeServerMethod: invoke,
      onHubConnected: () => () => {},
    });
    state.environmentChannel.apply(row.id, {
      recoveryScope: 'one',
      profiles: [work],
      active: work,
      source: 'session',
      generation: 1,
    });
    if (value === JSON.stringify([row])) {
      await vi.waitFor(() => expect(state.attempts.store.state[row.id]?.phase).toBe('retry'));
      expect(invoke.mock.calls.map(([call]) => call.method)).toEqual(['readSwitch']);
    } else expect(invoke).not.toHaveBeenCalled();
  }
});

it('retains an unknown receipt in browser storage across a fresh plugin load, then clears it on resolution', async () => {
  const data = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  });
  try {
    const web = await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/environmentSessionStore');
    const invoke = vi.fn<WebPluginRuntime['invokeServerMethod']>().mockRejectedValue(new Error('offline'));
    const runtime = { invokeServerMethod: invoke, onHubConnected: () => () => {} } as unknown as WebPluginRuntime;
    const stop = web.startEnvironmentRuntime(runtime);
    const view = { recoveryScope: 'host/person', generation: 1, profiles: [dev, work], active: dev, source: 'default' };
    web.environmentChannel.apply('a', view);
    await web.environment.pick('a', 'work', 1, true);
    expect(data.size).toBe(1);
    stop();
    vi.resetModules();
    const fresh = await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/environmentSessionStore');
    const close = fresh.startEnvironmentRuntime(runtime);
    invoke.mockImplementationOnce(async ({ input }) => ({
      ...(input as object),
      ok: true,
      generation: 2,
      profileId: 'work',
    }));
    fresh.environmentChannel.apply('a', { ...view, recoveryScope: undefined });
    expect(invoke).toHaveBeenCalledTimes(2);
    fresh.environmentChannel.apply('a', view);
    await vi.waitFor(() => expect(data.size).toBe(0));
    expect(invoke.mock.calls.map(([call]) => call.method)).toEqual(['switch', 'readSwitch', 'readSwitch']);
    close();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('separates sending from receipt recovery and ignores activity busy gating in useSwitchModel', async () => {
  const { createElement } = await import('react');
  // @ts-expect-error @types/react-dom is not a direct devDependency of po-environment
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { useSwitchModel } =
    await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/useEnvironmentSwitch');
  type SwitchProps = Parameters<typeof useSwitchModel>[0];
  type Model = ReturnType<typeof useSwitchModel>;
  const t = (_key: string, fallback: string) => fallback;
  function modelOf(props: SwitchProps): Model {
    let result: Model | undefined;
    renderToStaticMarkup(
      createElement(() => {
        result = useSwitchModel(props, t as Parameters<typeof useSwitchModel>[1]);
        return null;
      }),
    );
    if (!result) throw new Error('useSwitchModel did not run');
    return result;
  }
  const view = { generation: 2, profiles: [dev, work], active: work, default: dev, source: 'session' as const };
  const request = { sessionId: 'a', requestId: 'req-1', profileId: 'work', expectedGeneration: 1 };
  const onCheck = vi.fn();
  const onPick = vi.fn();

  const sending = modelOf({ view, attempt: { request, previous: null, phase: 'sending' }, onCheck, onPick });
  expect(sending.title).toBe('Switching environment...');
  expect(sending.detail).toContain('Current work continues.');
  expect(sending.detail).not.toMatch(/paused|host confirms/i);
  expect(sending.action).toBe('Switching environment...');
  expect(sending.submit).toBeUndefined();

  const checking = modelOf({ view, attempt: { request, previous: null, phase: 'checking' }, onCheck, onPick });
  expect(checking.title).toBe('Checking environment...');
  expect(checking.detail).toBe('Checking whether the environment changed...');
  expect(checking.action).toBe('Check status');
  expect(checking.submit).toBeUndefined();

  const pending = modelOf({ view: { ...view, pending: true }, onCheck, onPick });
  expect(pending.title).toBe('Checking environment...');
  expect(pending.detail).toBe('Checking whether the environment changed...');
  expect(pending.submit).toBeUndefined();

  const unknown = modelOf({ view, attempt: { request, previous: null, phase: 'unknown' }, onCheck, onPick });
  expect(unknown.title).toBe('Checking environment...');
  expect(unknown.detail).toBe('Could not confirm the switch. Check status before switching again.');
  expect(unknown.action).toBe('Check status');
  expect(unknown.submit).toBe(onCheck);

  const stale = modelOf({ view, attempt: { request, previous: null, phase: 'stale' }, onCheck, onPick });
  expect(stale.detail).toBe('Environment changed elsewhere. Review the current selection.');

  const doneWithBusy = modelOf({
    view,
    busy: true,
    attempt: { request, previous: null, phase: 'done', generation: 2 },
    onPick,
  });
  expect(doneWithBusy.rows).toBeDefined();
  expect(doneWithBusy.rows?.find((row) => row.current)?.id).toBe(work.id);
  expect(doneWithBusy.detail).not.toContain('Session environment switched.');
  expect(doneWithBusy.action).toBe('Switch');
  expect(doneWithBusy.submit).toBeUndefined();

  const doneBeforeSnapshot = modelOf({
    view: { generation: 1, profiles: [dev, work], active: dev, default: dev, source: 'default' as const },
    attempt: { request, previous: null, phase: 'done', generation: 2 },
    onPick,
  });
  expect(doneBeforeSnapshot.title).toBe('Checking environment...');
  expect(doneBeforeSnapshot.rows).toBeUndefined();
  expect(doneBeforeSnapshot.action).toBeUndefined();
  const legacyBusy = modelOf({ view, attempt: { request, previous: null, phase: 'busy' }, onPick });
  expect(legacyBusy.detail).toContain('This server could not switch right now. Try again shortly.');
  expect(legacyBusy.detail).not.toMatch(/paused|Wait for the current action/i);
});
