import { createPoPluginRegistry, type PoPluginCaller } from '@agimon-ai/po-core/pluginProtocol';
import type { PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import type { PoDbHandle } from '@agimon-ai/po-db';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { apiContracts } from '../../src/schemas/apiContracts';
import { createEnvironmentStore, type EnvironmentStore } from '../../src/services/environmentStore';
import { createEnvironmentSwitchMethods } from '../../src/services/environmentSwitch';
import { environmentNamespace } from '../support/database';
import { environmentDatabase } from '../support/database';

const mount = { scope: 'session', sessionId: 'clicked' } as const;
const identity = { connectionId: 'browser', hostOwner: true };
const ids = { sessionId: mount.sessionId, requestId: 'pin' };
let db: PoDbHandle;
let store: EnvironmentStore;
let pin: { sessionId: string; requestId: string; profileId: string; expectedGeneration: number };
const cleanups: Array<() => void> = [];
beforeEach(async () => {
  db = await environmentDatabase();
  store = createEnvironmentStore({ db: () => environmentNamespace(db) });
  const initial = await store.resolve(ids.sessionId);
  pin = { ...ids, profileId: initial.profile.id, expectedGeneration: initial.generation };
});
afterEach(async () => {
  for (const close of cleanups.splice(0)) close();
  await db.close();
});
function harness(
  preview?: Parameters<typeof createEnvironmentSwitchMethods>[4],
  options?: { assertAvailable?: () => void; store?: () => EnvironmentStore | undefined },
) {
  const registry = createPoPluginRegistry();
  const lifetime = new AbortController();
  const assertAvailable = vi.fn(
    options?.assertAvailable ??
      (() => {
        lifetime.signal.throwIfAborted();
      }),
  );
  const getStore = options?.store ?? (() => store);
  for (const method of createEnvironmentSwitchMethods(
    mount.sessionId,
    getStore,
    assertAvailable,
    lifetime.signal,
    preview,
  )) {
    method.register({
      registerMethod: (definition, handler) => ({ dispose: registry.register(mount, definition, handler) }),
    } as PoServerHostService);
  }
  cleanups.push(() => {
    lifetime.abort();
    registry.dispose();
  });
  const rpc = (method: string, input: unknown, caller: PoPluginCaller = identity) =>
    registry.invoke({ mount, service: 'environment', method, input }, 'client-to-server', caller);
  return { rpc, lifetime, assertAvailable };
}
it('declares exactly the mounted methods and a read-only channel', () => {
  expect(
    apiContracts.sockets.map(({ scope, service, member, direction }) => [scope, service, member, direction]),
  ).toEqual([
    ['session', 'environment', 'switch', 'client-to-server'],
    ['session', 'environment', 'readSwitch', 'client-to-server'],
    ['session', 'environment', 'previewSwitch', 'client-to-server'],
    ['host', 'po.hub', 'environment_session', 'server-to-client'],
  ]);
});
it('recovers a lost acknowledgement after remount and store restart without reapplying it', async () => {
  const first = harness();
  await first.rpc('switch', pin);
  first.lifetime.abort();
  store = createEnvironmentStore({ db: () => environmentNamespace(db) });
  const { rpc } = harness();
  const pinned = await store.resolve('clicked');
  expect(pinned.source).toBe('session');
  const receipt = { ...ids, ok: true, profileId: pin.profileId, generation: pinned.generation };
  expect(await rpc('readSwitch', ids)).toEqual(receipt);
  expect(await rpc('switch', pin)).toEqual(receipt);
  expect(await rpc('switch', { ...pin, profileId: null })).toMatchObject({ error: 'stale' });
  const catalog = await store.createProfile({
    key: 'work',
    label: 'Work',
    expectedRevision: (await store.snapshot()).revision,
  });
  const work = catalog.profiles.find((p) => p.key === 'work')!;
  await store.setDefault(work.id, catalog.revision);
  expect(await store.resolve('clicked')).toEqual(pinned);
  expect((await store.resolve('focused')).profile).toEqual(work);
  const undo = { ...ids, requestId: 'undo', expectedGeneration: pinned.generation, profileId: null };
  expect(await rpc('switch', undo)).toMatchObject({ ok: true, profileId: null });
  expect((await store.resolve('clicked')).profile).toEqual(work);
  expect(await rpc('switch', { ...undo, requestId: 'late' })).toMatchObject({ error: 'stale' });
  expect(await rpc('readSwitch', ids)).toEqual(receipt);
});
it('checks permission, availability, and the exact session on every invocation', async () => {
  const { rpc, assertAvailable } = harness();
  for (const [method, input] of [
    ['switch', pin],
    ['readSwitch', ids],
  ] as const) {
    expect(await rpc(method, { ...input, sessionId: 'focused' })).toMatchObject({ error: 'forbidden' });
    expect(await rpc(method, input, { connectionId: 'unverified' })).toMatchObject({ error: 'forbidden' });
    await expect(rpc(method, { ...input, hostOwner: true })).rejects.toThrow();
    await expect(rpc(method, { ...input, requestId: '' })).rejects.toThrow();
  }
  await expect(rpc('switch', { ...pin, expectedGeneration: 1.1 })).rejects.toThrow();
  expect(assertAvailable).not.toHaveBeenCalled();

  const unavailable = harness(undefined, {
    assertAvailable: () => {
      throw new Error('stopped');
    },
  });
  expect(await unavailable.rpc('switch', pin)).toEqual({ ...ids, ok: false, error: 'unavailable' });
  expect(await unavailable.rpc('readSwitch', ids)).toEqual({ ...ids, ok: false, error: 'unavailable' });

  const noStore = harness(undefined, { store: () => undefined });
  expect(await noStore.rpc('switch', pin)).toEqual({ ...ids, ok: false, error: 'unavailable' });
  expect(await noStore.rpc('readSwitch', ids)).toEqual({ ...ids, ok: false, error: 'unavailable' });
});
it('switches immediately without a headless agent, activity gate, or session-wide lock', async () => {
  const { rpc } = harness();
  const catalog = await store.createProfile({
    key: 'work',
    label: 'Work',
    expectedRevision: (await store.snapshot()).revision,
  });
  const work = catalog.profiles.find((p) => p.key === 'work')!;
  const toWork = { ...ids, requestId: 'to-work', profileId: work.id, expectedGeneration: pin.expectedGeneration };
  const result = await rpc('switch', toWork);
  expect(result).toEqual({
    sessionId: ids.sessionId,
    requestId: 'to-work',
    ok: true,
    profileId: work.id,
    generation: pin.expectedGeneration + 1,
  });
  const toDefault = {
    ...ids,
    requestId: 'to-default',
    profileId: pin.profileId,
    expectedGeneration: pin.expectedGeneration + 1,
  };
  expect(await rpc('switch', toDefault)).toMatchObject({
    ok: true,
    profileId: pin.profileId,
    generation: pin.expectedGeneration + 2,
  });
});
it('deduplicates in-flight requests per requestId while letting distinct concurrent requests race on generation', async () => {
  const catalog = await store.createProfile({
    key: 'work',
    label: 'Work',
    expectedRevision: (await store.snapshot()).revision,
  });
  const work = catalog.profiles.find((p) => p.key === 'work')!;
  const { rpc } = harness();

  // Hold the first request open inside switchSession.
  const realSwitch = store.switchSession.bind(store);
  let releaseFirst!: () => void;
  const firstEntered = new Promise<void>((resolve) => {
    vi.spyOn(store, 'switchSession').mockImplementationOnce(async (request) => {
      resolve();
      await new Promise<void>((done) => {
        releaseFirst = done;
      });
      return realSwitch(request);
    });
  });

  const first = rpc('switch', pin);
  await firstEntered;

  // Duplicate requestId and readSwitch for the in-flight request return 'pending'.
  expect(await rpc('switch', pin)).toEqual({ ...ids, ok: false, error: 'pending' });
  expect(await rpc('readSwitch', ids)).toEqual({ ...ids, ok: false, error: 'pending' });

  // A distinct concurrent requestId is NOT blocked with 'busy': it reaches the store and commits first.
  const second = { ...ids, requestId: 'second', profileId: work.id, expectedGeneration: pin.expectedGeneration };
  const secondResult = await rpc('switch', second);
  expect(secondResult).toMatchObject({
    ok: true,
    requestId: 'second',
    profileId: work.id,
    generation: pin.expectedGeneration + 1,
  });

  // When the first request finishes its store write, expectedGeneration rejects it as 'stale'.
  releaseFirst();
  expect(await first).toMatchObject({ ok: false, requestId: 'pin', error: 'stale' });
  expect((await store.resolve(ids.sessionId)).profile.id).toBe(work.id);

  // Subsequent duplicate with same requestId is no longer pending in memory.
  expect(await rpc('readSwitch', ids)).toMatchObject({ error: 'notFound' });
});
it('releases in-flight tracking on storage failure without exposing private errors', async () => {
  const { rpc } = harness();
  let reject!: (error: Error) => void;
  const write = vi.spyOn(store, 'switchSession').mockReturnValueOnce(
    new Promise((_, fail) => {
      reject = fail;
    }),
  );
  const pending = rpc('switch', pin);
  await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
  expect(await rpc('switch', pin)).toMatchObject({ error: 'pending' });
  expect(await rpc('readSwitch', ids)).toMatchObject({ error: 'pending' });
  reject(new Error('private storage detail'));
  expect(await pending).toEqual({ ...ids, ok: false, error: 'unavailable' });
  expect(await rpc('readSwitch', ids)).toMatchObject({ error: 'notFound' });
  expect(await rpc('switch', pin)).toMatchObject({ ok: true });
});
it('checks disconnect before persistence when caller aborts during availability check', async () => {
  const browser = new AbortController();
  const { rpc } = harness(undefined, {
    assertAvailable: () => {
      browser.abort();
    },
  });
  expect(await rpc('switch', pin, { ...identity, signal: browser.signal })).toMatchObject({ error: 'forbidden' });
  expect(await rpc('readSwitch', ids)).toMatchObject({ error: 'notFound' });
});
it('previews using atomic resolveView without an agent and rechecks after lookup', async () => {
  const account = { name: 'Linear', change: 'different' as const, inherited: false };
  const preview = vi.fn(async () => [{ ...account, value: 'private' }]);
  const resolveView = vi.spyOn(store, 'resolveView');
  const { rpc } = harness(preview);
  const input = { ...pin, targetId: pin.profileId };
  for (const request of [
    { ...input, sessionId: 'other' },
    { ...input, expectedGeneration: 0 },
    { ...input, targetId: 'other' },
  ])
    expect(await rpc('previewSwitch', request)).toMatchObject({ accounts: [] });
  expect(await rpc('previewSwitch', input, { connectionId: 'browser' })).toMatchObject({ accounts: [] });
  expect(preview).not.toHaveBeenCalled();
  expect(await rpc('previewSwitch', { ...input, profileId: null })).toMatchObject({ accounts: [account] });
  expect(preview).toHaveBeenCalledWith(input.targetId, input.expectedGeneration);
  expect(resolveView).toHaveBeenCalled();
  expect(await rpc('previewSwitch', input)).toMatchObject({ accounts: [account] });
  expect(JSON.stringify(await rpc('previewSwitch', input))).not.toContain('private');

  // Preview succeeds even while another switch request is in flight until generation advances.
  const realSwitch = store.switchSession.bind(store);
  let releaseWrite!: () => void;
  const writeEntered = new Promise<void>((resolve) => {
    vi.spyOn(store, 'switchSession').mockImplementationOnce(async (request) => {
      resolve();
      await new Promise<void>((done) => {
        releaseWrite = done;
      });
      return realSwitch(request);
    });
  });
  const inflight = rpc('switch', pin);
  await writeEntered;
  expect(await rpc('previewSwitch', input)).toMatchObject({ accounts: [account] });
  releaseWrite();
  await inflight;

  // Concurrent switch committing during preview invalidates the preview result.
  const next = await store.resolve(ids.sessionId);
  const nextInput = { ...input, expectedGeneration: next.generation };
  preview.mockImplementationOnce(async () => {
    await store.switchSession({ ...pin, requestId: 'concurrent', expectedGeneration: next.generation });
    return [{ ...account, value: 'private' }];
  });
  expect(await rpc('previewSwitch', nextInput)).toMatchObject({ accounts: [] });
});
