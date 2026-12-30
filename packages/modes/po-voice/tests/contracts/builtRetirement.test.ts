import { defineEffectServerPlugin, defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';
import { expect, it, vi, onTestFinished } from 'vitest';

import type { VoiceDeviceRelease } from '../../src/types/clientMedia';
import { browserMedia, candidate, served, voice, selection, connect, capture } from './builtRetirement.fixture';

const options = { onNotice: () => undefined, factoryTimeoutMs: 300 };

it('allows a released session to restart after it goes dormant and another session uses the device', async () => {
  const owner = {};
  for (const id of ['one', 'two', 'one']) {
    const f = await served(id, owner);
    try {
      expect(await f.scope.install([await candidate('idle')])).toEqual([voice]);
      const client = browserMedia(f.scope);
      const connected = await connect(f.scope, client);
      expect(connected.status).toBe(200);
      expect(await connected.json()).toMatchObject({ obligations: [] });
      expect((await capture(f.scope)).status).toBe(201);
      const event = await client('events?clientId=browser&connectionId=connection&after=0');
      expect(event.status).toBe(200);
      const started = (await event.json()) as Pick<VoiceDeviceRelease, 'acquisitionToken' | 'retirementGeneration'>;
      expect(started).toMatchObject({ type: 'capture-start', captureId: 'test' });
      const { acquisitionToken, retirementGeneration } = started;
      const stop = await f.scope.apiHandler('voice-media')!.fetch(
        new Request('http://voice/host/capture/abort', {
          method: 'POST',
          headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
          body: JSON.stringify({ captureId: 'test' }),
        }),
      );
      expect(stop.status).toBe(204);
      expect(f.store.blocked({ sessionId: id })).toBe(true);
      const proof = { acquisitionToken, retirementGeneration, hardwareReleased: true };
      expect((await client('device-released', proof)).status).toBe(204);
      expect((await client('disconnect', { clientId: 'browser', connectionId: 'connection' })).status).toBe(204);
      expect(f.store.status(id)).toEqual([]);
      // Headless shutdown stops API activities before the package scope is disposed.
      for (const stopActivity of [...f.activities.values()].reverse()) stopActivity();
    } finally {
      await f.dispose();
    }
  }
});

it('rejects a blind replacement and restores capable Voice without reacquiring hardware', async () => {
  const f = await served();
  onTestFinished(f.dispose);
  const { scope } = f;
  const restored = vi.fn();
  expect(await scope.install([await candidate('first', { mount: restored })])).toEqual([voice]);
  const mounted = vi.fn();
  const key = f.block();
  const failed = vi.fn();
  expect(
    await scope.install([await candidate('blind', { blind: true, mount: mounted })], {
      ...options,
      onPackageFailed: failed,
    }),
  ).toEqual([voice]);
  expect(mounted).not.toHaveBeenCalled();
  expect(restored).toHaveBeenCalledTimes(2);
  expect(failed).toHaveBeenCalledWith(expect.objectContaining({ reason: 'media_release_obligation_barrier' }));
  const response = await connect(scope);
  expect(response.status, await response.text()).toBe(200);
  const blocked = await capture(scope);
  expect(blocked.status).toBe(409);
  expect(await blocked.text()).toContain('Voice device release not confirmed.');
  expect(await f.store.recover({ ...key, ownerAuthorized: true, confirmLocalReset: true })).toBe(true);
  const ready = await capture(scope);
  expect(ready.status, await ready.text()).toBe(201);
});

it('keeps Desktop recovery tied to the retired grant across a built Voice replacement', async () => {
  const bridge = {
    available: true,
    request: async () => undefined,
    stopGrant: vi.fn(async () => true),
    verifyRevoked: vi.fn(async () => true).mockResolvedValueOnce(false),
  };
  const f = await served('one', {}, bridge);
  onTestFinished(f.dispose);
  expect(await f.scope.install([await candidate('desktop-first')])).toEqual([voice]);
  const sessionId = 'one';
  const desktopTarget = { sessionId, activationAttemptId: 'retired', grantId: 'old-grant' };
  const key = { sessionId, retirementGeneration: f.store.begin({ sessionId }), obligation: 'desktop' as const };
  f.store.require({ ...key, desktopTarget });
  f.store.end(key);
  expect(await f.scope.install([await candidate('desktop-next')])).toEqual([voice]);
  const recovery = { ...key, ownerAuthorized: true };
  expect(await f.store.recover(recovery)).toBe(false);
  expect(f.store.blocked({ sessionId })).toBe(true);
  expect(await f.store.recover(recovery)).toBe(true);
  expect(f.store.blocked({ sessionId })).toBe(false);
  expect(bridge.stopGrant.mock.calls).toEqual([[desktopTarget], [desktopTarget]]);
  expect(bridge.verifyRevoked.mock.calls).toEqual([[desktopTarget], [desktopTarget]]);
});
it('checks proof on dependency reconciliation', async () => {
  const f = await served();
  onTestFinished(f.dispose);
  const mount = vi.fn();
  const failed = vi.fn();
  expect(
    await f.scope.install([await candidate('old', { blind: true, mount })], { ...options, onPackageFailed: failed }),
  ).toEqual([voice]);
  f.block();
  await f.rebind();
  await vi.waitFor(() =>
    expect(failed).toHaveBeenCalledWith(
      expect.objectContaining({ stage: 'reconcile', reason: 'media_release_obligation_barrier' }),
    ),
  );
  expect(mount).toHaveBeenCalledOnce();
});

it.each(['failed candidate', 'probation'])(
  'blocks blind rollback after %s leaves a device obligation',
  async (path) => {
    const f = await served();
    onTestFinished(f.dispose);
    const { scope } = f;
    const mount = vi.fn();
    expect(await scope.install([await candidate('old', { blind: true, mount })])).toEqual([voice]);
    const broken = await candidate('bad', {
      mount() {
        if (path === 'failed candidate') {
          f.block();
          throw new Error('failed after acquisition');
        }
      },
    });
    const installed = await scope.install([broken], { ...options, probation: { defectThreshold: 1 } });
    if (path === 'probation') {
      expect(installed).toEqual([voice]);
      f.block();
      expect(scope.recordAttributedRejection(voice, 'bad')).toBe(true);
      await scope.install([]);
    } else expect(installed).toEqual([]);
    expect(scope.loadedPackages()).toEqual([]);
    expect(mount).toHaveBeenCalledOnce();
    expect(f.store.blocked({ sessionId: 'one' })).toBe(true);
  },
);

it.each(['reconcile', 'failed candidate', 'timed out candidate', 'probation'])(
  'does not remount across delayed peer withdrawal during %s',
  async (path) => {
    const f = await served();
    onTestFinished(f.dispose);
    const { scope, peerAgents } = f;
    const mount = vi.fn();
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let finishStartup!: () => void;
    const startup = new Promise<void>((resolve) => {
      finishStartup = resolve;
    });
    const stop = vi.fn(() => hold);
    const old = await candidate('old', { mount, stop: path === 'reconcile' ? stop : undefined });
    expect(await scope.install([old], options)).toEqual([voice]);
    expect(peerAgents.get('one')).toBeDefined();
    try {
      if (path === 'reconcile') {
        await f.rebind();
      } else {
        const bad = await candidate('bad', {
          stop,
          startup: path === 'timed out candidate' ? startup : undefined,
          mount() {
            if (path === 'failed candidate') throw new Error('failed after registering peer');
          },
        });
        const installed = await scope.install([bad], { ...options, probation: { defectThreshold: 1 } });
        if (path === 'probation') {
          expect(installed).toEqual([voice]);
          expect(scope.recordAttributedRejection(voice, 'bad')).toBe(true);
          await scope.install([]);
        } else expect(installed).toEqual([]);
      }
      finishStartup();
      await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
      expect(peerAgents.get('one')).toBeDefined();
      expect(await scope.install([await candidate('replacement')], options)).toEqual([]);
      expect(mount).toHaveBeenCalledOnce();
      expect(f.duplicate).not.toHaveBeenCalled();
    } finally {
      finishStartup();
      release();
    }
    await vi.waitFor(() => expect(peerAgents.get('one')).toBeUndefined());
    expect(await scope.install([await candidate('recovered')], options)).toEqual([voice]);
    expect(f.duplicate).not.toHaveBeenCalled();
  },
);

it('fences fresh and deferred activation after timeout without blocking another session', async () => {
  const owner = {};
  const f = await served('one', owner);
  onTestFinished(f.dispose);
  const other = await served('two', owner);
  onTestFinished(other.dispose);
  expect(other.store).toBe(f.store);
  const { scope } = f;
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  onTestFinished(() => release());
  const stop = vi.fn(() => hold);
  expect(await scope.install([await candidate('slow', { stop })])).toEqual([voice]);
  const original = f.peerAgents.get('one');
  expect(original).toBeDefined();
  const withdraw = f.activities.get('api:voice')!;
  const mount = vi.fn();
  const next = await candidate('new', { mount });
  expect(await scope.install([next], options)).toEqual([]);
  expect(stop).toHaveBeenCalledOnce();
  expect(f.peerAgents.get('one')).toBe(original);
  expect(await scope.install([next], options)).toEqual([]);
  await scope.install([{ ...next, retained: true, initiallyEligible: false }], options);
  expect(await scope.installDeferred(selection)).toEqual([]);
  expect(mount).not.toHaveBeenCalled();
  f.block();
  expect(await other.scope.install([await candidate('other', { blind: true })])).toEqual([voice]);
  release();
  await vi.waitFor(async () => expect(await scope.installDeferred(selection)).toEqual([voice]));
  expect(mount).toHaveBeenCalledOnce();
  expect(f.duplicate).not.toHaveBeenCalled();
  expect(f.peerAgents.get('one')).toBeDefined();
  expect(f.peerAgents.get('one')).not.toBe(original);
  const successor = scope.apiHandler('voice');
  withdraw();
  expect(scope.apiHandler('voice')).toBe(successor);
  for (const live of [scope, other.scope])
    expect((await live.apiHandler('voice')!.fetch(new Request('http://voice/status'))).status).toBe(426);
});

it('does not republish blind Voice when another staged root forces publication undo', async () => {
  const f = await served();
  onTestFinished(f.dispose);
  const { scope } = f;
  const mount = vi.fn();
  expect(await scope.install([await candidate('old', { blind: true, mount })])).toEqual([voice]);
  const staged = vi.fn();
  const failing = defineEffectServerPlugin({
    name: 'later',
    session: {
      roots: [
        defineRoot(
          Effect.sync(() => {
            f.block();
            throw new Error('late failure');
          }),
        ),
      ],
      contributions: {},
    },
  });
  // Core strips the internal transaction entrypoint from its published declarations.
  const transaction = scope as typeof scope & { reload: typeof scope.install };
  const notice = vi.fn();
  await expect(
    transaction.reload([await candidate('staged', { mount: staged }), failing], { onNotice: notice }),
  ).rejects.toThrow('late failure');
  expect(notice).toHaveBeenCalledWith(expect.stringContaining('media_release_obligation_barrier'));
  expect(staged).toHaveBeenCalledOnce();
  expect(mount).toHaveBeenCalledOnce();
  expect(scope.apiHandler('voice')).toBeUndefined();
  expect(scope.loadedPackages()).toEqual([]);

  const blind = await candidate('fresh-blind', { blind: true, mount });
  expect(await scope.install([blind], options)).toEqual([]);
  await scope.install([{ ...blind, retained: true, initiallyEligible: false }], options);
  expect(await scope.installDeferred(selection)).toEqual([]);
  expect(mount).toHaveBeenCalledOnce();
  expect(await scope.install([await candidate('recovery')])).toEqual([voice]);
  expect(f.store.blocked({ sessionId: 'one' })).toBe(true);
});
