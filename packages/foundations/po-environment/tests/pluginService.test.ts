import type { PoApprovalService } from '@agimon-ai/po-core/approval';
import type { PoShellVariables } from '@agimon-ai/po-core/shell';
import type { PoDbHandle } from '@agimon-ai/po-db';
import { createVaultBroker, serveVaultSettings, type VaultBroker } from '@agimon-ai/po-vault';
import { createMemoryVault } from '@agimon-ai/po-vault/testing';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEnvironmentGrants } from '../src/services/environmentGrants';
import { bindCapabilities, createEnvironmentService, sessionEnvironment } from '../src/services/environmentService';
import { createEnvironmentStore } from '../src/services/environmentStore';
import { environmentNamespace } from './support/database';
import { environmentDatabase } from './support/database';

let db: PoDbHandle;

beforeEach(async () => {
  db = await environmentDatabase();
});

afterEach(async () => {
  await db.close();
});

describe('environment service', () => {
  it('saves an owner policy, verifies inherited and granted use, and stops dispatch on revocation', async () => {
    const store = createEnvironmentStore({ db: () => environmentNamespace(db), randomId: () => 'work' });
    await store.createProfile({ key: 'work', label: 'Work', expectedRevision: 1 });
    await store.setSession('s', 'work', 1);
    const catalog = createEnvironmentService(store);
    const submit = vi.fn<PoApprovalService['submit']>(async () => ({ id: 'receipt' }));
    const approval = vi.fn((): PoApprovalService => ({
      submit,
      registerExecutor: () => () => {},
      grantDecisionStatus: async () => 'minted',
      commitHookGrants: async () => true,
    }));
    let afterAuthorization: (() => Promise<void>) | undefined;
    const device = createMemoryVault();
    const saved = await serveVaultSettings(
      { device },
      new Request('https://po.test/entries/secret', {
        method: 'POST',
        body: JSON.stringify({
          environmentId: 'default',
          shared: false,
          expectRevision: null,
          draft: {
            name: 'TEST',
            value: 'synthetic',
            sites: 'https://example.test',
            plugin: 'reports',
            iosApps: '',
            macApps: '',
          },
        }),
      }),
    );
    expect(saved?.status).toBe(200);
    const real = createVaultBroker(device);
    const broker: VaultBroker = {
      ...real,
      async credential(input) {
        const credential = await real.credential(input);
        if (!credential) return undefined;
        return {
          ...credential,
          use: (authorize, dispatch) =>
            credential.use(async () => {
              await authorize();
              await afterAuthorization?.();
            }, dispatch),
        };
      },
    };
    const send = vi.fn(async () => new Response(null));
    const service = sessionEnvironment(
      () => catalog,
      's',
      () => undefined,
      { store: () => store, broker: () => broker, approval, workspaceId: 'workspace', request: send },
    );
    const request = {
      namespace: 'secrets',
      key: 'TEST',
      purpose: 'verify',
      destination: 'https://example.test',
      expectedGeneration: 2,
    };
    try {
      const reports = service.forCaller('reports', () => true);
      expect(await reports.useCredential(request)).toEqual({ sourceId: 'default', dispatched: true });
      expect(approval).not.toHaveBeenCalled();
      send.mockRejectedValueOnce(new Error('Bearer synthetic', { cause: 'synthetic' }));
      await expect(reports.useCredential(request)).rejects.toMatchObject({
        message: 'Credential verification failed.',
        cause: 'transport',
      });
      send.mockResolvedValueOnce(new Response(null, { status: 403, statusText: 'synthetic' }));
      await expect(reports.useCredential(request)).rejects.toMatchObject({
        message: 'Credential verification failed.',
        cause: 'rejected',
      });
      await expect(service.forCaller('other', () => true).useCredential(request)).rejects.toThrow('denied');
      await expect(reports.useCredential({ ...request, destination: 'https://example.test?secret' })).rejects.toThrow();
      await expect(reports.useCredential({ ...request, destination: 'https://other.test' })).rejects.toThrow(
        'destination denied',
      );
      await expect(reports.useCredential({ ...request, purpose: 'browser' })).rejects.toThrow('not supported');
      await store.setSession('s', null, 2);
      await expect(reports.useCredential(request)).rejects.toThrow('changed');
      const explicit = { ...request, environmentId: 'work', expectedGeneration: (await reports.current()).generation };
      const grants = createEnvironmentGrants(store);
      const host = await store.hostIdentity();
      expect(await reports.useCredential(explicit)).toEqual({ sourceId: 'default', dispatched: true });
      expect(send).toHaveBeenLastCalledWith(
        request.destination,
        expect.objectContaining({
          method: 'HEAD',
          redirect: 'error',
          credentials: 'omit',
          headers: { Authorization: 'Bearer synthetic' },
        }),
      );
      afterAuthorization = async () => {
        const [grant] = await grants.list(host);
        await grants.revoke(grant!.requestId, grant!.revision, host);
      };
      await expect(reports.useCredential(explicit)).rejects.toThrow('not granted');
      expect(submit).toHaveBeenCalledOnce();
      expect(JSON.stringify(submit.mock.calls)).not.toContain('synthetic');
      afterAuthorization = undefined;
      await expect(reports.useCredential(explicit)).rejects.toThrow('denied');
      expect(send).toHaveBeenCalledTimes(4);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('exposes only reads, and returns data a caller cannot use to change the store', async () => {
    const store = createEnvironmentStore({ db: () => environmentNamespace(db) });
    const service = createEnvironmentService(store);
    expect(Object.keys(service).sort()).toEqual(['resolve', 'settings', 'snapshot', 'subscribe']);
    const first = await service.resolve('s1');
    first.profile.label = 'changed';
    expect((await service.resolve('s1')).profile.label).toBe('Default');
  });

  it('passes committed changes to subscribers', async () => {
    const store = createEnvironmentStore({ db: () => environmentNamespace(db) });
    const service = createEnvironmentService(store);
    const listener = vi.fn();
    const stop = service.subscribe(listener);
    const start = await store.resolve('s1');
    await store.setSession('s1', start.profile.id, start.generation);
    expect(listener).toHaveBeenCalledOnce();
    stop();
  });
  it('binds invalidation listeners before selection is ready without allowing reads', async () => {
    const store = createEnvironmentStore({ db: () => environmentNamespace(db) });
    const catalog = createEnvironmentService(store);
    const owner = new AbortController();
    let ready = false;
    const factory = sessionEnvironment(
      () => catalog,
      'first',
      () => {
        owner.signal.throwIfAborted();
        if (!ready) throw new Error('Selection pending');
      },
      {
        ownerSignal: owner.signal,
        workspaceId: 'workspace',
        store: () => store,
        broker: () => undefined,
        approval: () => undefined,
      },
    );
    const caller = factory.forCaller('reports', () => true);
    const changed = vi.fn();
    const stop = caller.subscribe(changed);
    await expect(caller.current()).rejects.toThrow('Selection pending');
    expect(() => factory.forCaller('expired', () => false).subscribe(changed)).toThrow('expired');
    await store.setSession('first', 'default', 1);
    expect(changed).toHaveBeenCalledOnce();
    ready = true;
    expect((await caller.current()).profile.id).toBe('default');
    stop();
    owner.abort(new Error('Stopped'));
    expect(() => caller.subscribe(changed)).toThrow('Stopped');
  });

  it('limits a caller to one session and rejects in-flight reads after revocation', async () => {
    const store = createEnvironmentStore({ db: () => environmentNamespace(db) });
    const catalog = createEnvironmentService(store);
    const active = new AbortController();
    const factory = sessionEnvironment(
      () => catalog,
      'first',
      () => active.signal.throwIfAborted(),
    );
    let allowed = true;
    const cleanups: (() => void)[] = [];
    const caller = factory.forCaller(
      'reports',
      () => allowed,
      (stop) => cleanups.push(stop),
    );
    const declaration = { key: 'region', label: 'Region', type: 'string' } as const;
    caller.declareSettings([declaration]);
    expect(store.settings.list()).toEqual([{ caller: 'reports', ...declaration }]);
    const changed = vi.fn();
    caller.subscribe(changed);
    for (const stop of cleanups) stop();
    expect(store.settings.list()).toEqual([]);
    const other = factory.forCaller('other', () => true);
    expect(caller).not.toHaveProperty('forCaller');
    expect(caller).not.toHaveProperty('resolve');
    await store.setSession('second', 'default', 1);
    expect(changed).not.toHaveBeenCalled();
    expect((await caller.current()).source).toBe('default');
    const pending = caller.current();
    allowed = false;
    await expect(pending).rejects.toThrow('expired');
    await expect(caller.current()).rejects.toThrow('expired');
    expect((await other.current()).profile.id).toBe('default');
    active.abort();
    await expect(other.current()).rejects.toThrow();
  });

  it('withdraws partial credential bindings on failure', async () => {
    const unavailable = vi.fn();
    const release = vi.fn(async () => undefined);
    const stop = bindCapabilities<string>(
      (attach) => attach('synthetic'),
      async (_, signal, own) => {
        own(release);
        expect(signal.aborted).toBe(false);
        throw new Error('synthetic');
      },
      unavailable,
    );
    await vi.waitFor(() => expect(unavailable).toHaveBeenCalledOnce());
    expect(unavailable).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Credential registration failed.',
        cause: 'registration',
      }),
    );
    await stop();
    expect(release).toHaveBeenCalledOnce();
  });

  it('reports nothing when the session closes while its credentials are still connecting', async () => {
    const release = vi.fn(async () => {});
    const unavailable = vi.fn();
    let connected = () => {};
    const stop = bindCapabilities<string>(
      (attach) => attach('synthetic'),
      async (_, signal, own) => {
        own(release);
        await new Promise<void>((resolve) => (connected = resolve));
        signal.throwIfAborted();
      },
      unavailable,
    );
    await Promise.resolve();
    const stopped = stop();
    connected();
    await stopped;
    expect(release).toHaveBeenCalledOnce();
    expect(unavailable).not.toHaveBeenCalled();
  });

  it('serves atomic shell binding and snapshot, rejects catalog swap mid-read, and keeps variables-only compatibility', async () => {
    const store = createEnvironmentStore({ db: () => environmentNamespace(db), randomId: () => 'work' });
    await store.createProfile({ key: 'work', label: 'Work', expectedRevision: 1 });
    await store.writeVariables('default', 0, [{ name: 'MODE', value: 'default' }]);
    await store.writeVariables('work', 0, [{ name: 'MODE', value: 'work' }]);

    const variablesOnly: PoShellVariables = {
      variables: () => Effect.succeed({ MODE: 'legacy' }),
    };
    expect(await Effect.runPromise(variablesOnly.variables())).toEqual({ MODE: 'legacy' });

    const first = createEnvironmentService(store);
    const second = createEnvironmentService(store);
    let current = first;
    const owner = new AbortController();
    const session = sessionEnvironment(
      () => current,
      's1',
      () => owner.signal.throwIfAborted(),
      {
        ownerSignal: owner.signal,
        workspaceId: 'workspace',
        store: () => store,
        broker: () => undefined,
        approval: () => undefined,
      },
    );

    const b1 = await Effect.runPromise(session.binding());
    expect(b1).toEqual({ profileId: 'default', generation: 1 });
    expect(Object.keys(b1).sort()).toEqual(['generation', 'profileId']);

    const snap1 = await Effect.runPromise(session.snapshot());
    expect(snap1).toEqual({ profileId: 'default', generation: 1, variables: { MODE: 'default' } });

    await store.setSession('s1', 'work', 1);
    expect(await Effect.runPromise(session.binding())).toEqual({ profileId: 'work', generation: 2 });
    expect(await Effect.runPromise(session.snapshot())).toEqual({
      profileId: 'work',
      generation: 2,
      variables: { MODE: 'work' },
    });

    // Simulate catalog replacement mid-read.
    const originalResolve = first.resolve;
    first.resolve = async (id, signal) => {
      const result = await originalResolve(id, signal);
      current = second;
      return result;
    };
    await expect(Effect.runPromise(session.binding())).rejects.toThrow();

    current = first;
    const originalSnapshot = store.resolveVariablesSnapshot;
    const swappedStore = {
      ...store,
      async resolveVariablesSnapshot(id: string, signal?: AbortSignal) {
        const result = await originalSnapshot(id, signal);
        current = second;
        return result;
      },
    };
    const swappedSession = sessionEnvironment(
      () => current,
      's1',
      () => owner.signal.throwIfAborted(),
      {
        ownerSignal: owner.signal,
        workspaceId: 'workspace',
        store: () => swappedStore,
        broker: () => undefined,
        approval: () => undefined,
      },
    );
    await expect(Effect.runPromise(swappedSession.snapshot())).rejects.toThrow();

    owner.abort(new Error('stopped'));
    await expect(Effect.runPromise(session.binding())).rejects.toThrow();
    await expect(Effect.runPromise(session.snapshot())).rejects.toThrow();
  });

  it('attaches subscribe before catalog readiness via followCatalog and notifies on arrival, change, withdrawal, and replacement', async () => {
    const store = createEnvironmentStore({ db: () => environmentNamespace(db) });
    const first = createEnvironmentService(store);
    const second = createEnvironmentService(store);
    const owner = new AbortController();
    let activeCatalog: typeof first | undefined;
    let attachListener: ((catalog: typeof first) => () => void) | undefined;
    let detachCatalog: (() => void) | undefined;
    const stopFollower = vi.fn(() => {
      detachCatalog?.();
      detachCatalog = undefined;
      attachListener = undefined;
    });
    const session = sessionEnvironment(
      () => activeCatalog,
      's1',
      () => owner.signal.throwIfAborted(),
      {
        ownerSignal: owner.signal,
        followCatalog: (attach) => {
          attachListener = attach;
          return stopFollower;
        },
        workspaceId: 'workspace',
        store: () => store,
        broker: () => undefined,
        approval: () => undefined,
      },
    );
    const caller = session.forCaller('po-profile', () => true);
    const changed = vi.fn();
    // Subscribing before catalog arrives must not throw 'Environment catalog unavailable.'
    const stop = caller.subscribe(changed);
    expect(changed).not.toHaveBeenCalled();
    await expect(caller.current()).rejects.toThrow('Environment catalog unavailable.');

    // Catalog arrives later -> listener is notified immediately on readiness.
    activeCatalog = first;
    detachCatalog = attachListener!(first);
    expect(changed).toHaveBeenCalledTimes(1);

    // Store mutation on the active catalog notifies listener.
    await store.setSession('s1', 'default', 1);
    expect(changed).toHaveBeenCalledTimes(2);

    // Catalog withdrawal notifies listener and detaches old catalog listener.
    activeCatalog = undefined;
    detachCatalog();
    detachCatalog = undefined;
    expect(changed).toHaveBeenCalledTimes(3);
    await store.setSession('s1', 'default', 2);
    expect(changed).toHaveBeenCalledTimes(3);

    // Replacement catalog notifies listener and delivers subsequent changes.
    activeCatalog = second;
    detachCatalog = attachListener!(second);
    expect(changed).toHaveBeenCalledTimes(4);
    await store.setSession('s1', 'default', 3);
    expect(changed).toHaveBeenCalledTimes(5);

    // Unsubscribing stops further notifications and does not fire on teardown.
    stop();
    expect(stopFollower).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenCalledTimes(5);
  });
});
