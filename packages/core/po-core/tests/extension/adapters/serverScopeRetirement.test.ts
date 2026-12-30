import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { defineRoot, defineRoute } from '../../../src/extensions/effectExtensionFile';
import { defineEffectServerPlugin } from '../../../src/extensions/effectServerPlugin';
import { PoHeadlessHost } from '../../../src/schemas/headless';
import { PO_HOST_MEDIA_RELEASE_CONTRACT } from '../../../src/schemas/hostServiceContracts';
import type { PoApiHandler } from '../../../src/schemas/packageApi';
import { defineServiceContract } from '../../../src/schemas/serverScope';
import { PoServerScope } from '../../../src/server/serverScope';
import { voice } from '../../../src/server/serverScopeAccess';
import { GenerationActivityLedger } from '../../../src/server/serverScopeStores';
import { createHostMediaReleaseStore } from '../../../src/services/hostMediaRelease';
import { createPoServerHost } from '../../../src/services/serverHost';
import { scopePlugin } from '../../support/effectPlugin';

function barrier() {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, waiting };
}

async function served() {
  const host = createPoServerHost({
    scope: 'session',
    context: { scope: 'session', sessionId: 'one', cwd: '/repo', onNotice: vi.fn() },
  });
  const scope = await PoServerScope.open('session');
  await scope.serve({ host, platform: createNodePlatform() });
  return {
    scope,
    store: scope.resolve(PO_HOST_MEDIA_RELEASE_CONTRACT)!,
    async dispose() {
      await scope.dispose();
      host.dispose();
    },
  };
}

function build(name: string, apply?: Parameters<typeof scopePlugin>[1], handler?: PoApiHandler, aware = false) {
  const plugin = scopePlugin(name, apply, {
    contributions: handler
      ? {
          api: [defineRoute({ basePath: 'voice', start: () => handler })],
        }
      : {},
  });
  return {
    ...plugin,
    session: {
      ...plugin.session!,
      roots: plugin.session!.roots.map((root) => ({
        ...root,
        exclusive: true,
        enforcesMediaReleaseObligations: aware,
      })),
    },
  };
}

const options = { factoryTimeoutMs: 100, onNotice: vi.fn() };

it.each(['clean', 'failed', 'later activity', 'outstanding proof'])(
  'joins early session API retirement and preserves release barriers: %s',
  async (scenario) => {
    const store = createHostMediaReleaseStore();
    const sessionId = 'one';
    const ledger = new GenerationActivityLedger(store, sessionId);
    ledger.assertReleaseAware(true);
    const finish = barrier();
    const retire = vi.fn(async () => {
      await finish.waiting;
      if (scenario === 'failed') throw new Error('retirement failed');
    });
    const stop = ledger.registerRetire(retire);
    ledger.onActivity();
    if (scenario === 'outstanding proof')
      store.require({ sessionId, retirementGeneration: store.begin({ sessionId }), obligation: 'device' });
    stop();
    expect(retire).toHaveBeenCalledOnce();
    if (scenario === 'later activity') ledger.onActivity();
    const retirement = ledger.retire(Date.now() + 1_000)!;
    finish.release();
    if (scenario === 'failed') {
      await expect(retirement.pending).rejects.toThrow('retirement failed');
      retirement.uncertain();
    } else await retirement.pending;
    expect(retire).toHaveBeenCalledOnce();
    expect(store.status(sessionId)).toHaveLength(scenario === 'clean' ? 0 : 1);
  },
);
it('retires while the published handler can still accept proof, then closes exactly once', async () => {
  const { scope, dispose } = await served();
  const started = barrier();
  const proof = barrier();
  const close = vi.fn();
  const retire = vi.fn(() => {
    started.release();
    return proof.waiting;
  });
  try {
    await scope.install([
      build(voice, undefined, {
        fetch: () => {
          proof.release();
          return new Response();
        },
        close,
        retire,
      }),
    ]);
    const replacing = scope.reload([build(voice)]);
    await started.waiting;
    expect(close).not.toHaveBeenCalled();
    await scope.apiHandler('voice')!.fetch(new Request('http://local/client/device-released', { method: 'POST' }));
    await replacing;
    expect(retire).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    proof.release();
    await dispose();
  }
});

it('refuses the first legacy capture after the activity snapshot while retirement is pending', async () => {
  const { scope, store, dispose } = await served();
  const started = barrier();
  const finish = barrier();
  const fetch = vi.fn(() => new Response());
  try {
    await scope.install([
      build(voice, undefined, {
        fetch,
        close: vi.fn(),
        retire: () => {
          started.release();
          return finish.waiting;
        },
      }),
    ]);
    const replacing = scope.reload([build(voice)]);
    await started.waiting;
    const handler = scope.apiHandler('voice')!;
    try {
      await expect(async () =>
        handler.fetch(new Request('http://local/client/connect', { method: 'POST' })),
      ).rejects.toThrow(/reloading/);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      finish.release();
      await replacing;
    }
    expect(store.blocked({ sessionId: 'one' })).toBe(false);
  } finally {
    finish.release();
    await dispose();
  }
});

it.each(['/status', '/client/connect'])('keeps legacy activity across disconnect: %s', async (path) => {
  const { scope, store, dispose } = await served();
  try {
    await scope.install([build(voice, undefined, { fetch: () => new Response(), close: vi.fn() })]);
    await scope
      .apiHandler('voice')!
      .fetch(new Request('http://local' + path, { method: path === '/status' ? 'GET' : 'POST' }));
    await scope.uninstall([voice]);
    const active = path !== '/status';
    expect(store.blocked({ sessionId: 'one' })).toBe(active);
    expect(await scope.install([build(voice)], options)).toEqual(active ? [] : [voice]);
    expect(await scope.install([build(voice, undefined, undefined, true)])).toEqual([voice]);
    expect(store.blocked({ sessionId: 'one' })).toBe(active);
  } finally {
    await dispose();
  }
});

it('refuses rollback and fresh exclusive admission until delayed cleanup actually finishes', async () => {
  const scope = await PoServerScope.open('session');
  const hold = barrier();
  const mount = vi.fn();
  const next = build('reader', mount);
  try {
    await scope.install([build('reader', () => () => hold.waiting)]);
    expect(await scope.install([next], options)).toEqual([]);
    expect(await scope.install([next], options)).toEqual([]);
    expect(mount).not.toHaveBeenCalled();
    hold.release();
    await vi.waitFor(async () => expect(await scope.install([next], options)).toEqual(['reader']));
    expect(mount).toHaveBeenCalledTimes(1);
  } finally {
    hold.release();
    await scope.dispose();
  }
});

it('revalidates the physical barrier before the reload transaction publishes', async () => {
  const { scope, store, dispose } = await served();
  try {
    await scope.install([build(voice, undefined, undefined, true)]);
    await expect(
      scope.reload([
        build(voice),
        scopePlugin('writer', () => {
          const sessionId = 'one';
          store.require({ sessionId, retirementGeneration: store.begin({ sessionId }), obligation: 'device' });
        }),
      ]),
    ).rejects.toThrow('media_release_obligation_barrier');
    expect(scope.loadedPackages().map((x) => x.packageName)).toEqual([voice]);
  } finally {
    await dispose();
  }
});

it('reports a late mount rejection once without exposing the factory error', async () => {
  const scope = await PoServerScope.open('session');
  const factory = barrier();
  const onNotice = vi.fn();
  try {
    const reader = build('reader', async () => {
      await factory.waiting;
      throw new Error('private factory detail');
    });
    await scope.install([reader], { ...options, onNotice });
    factory.release();
    await vi.waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith("server package 'reader' rejected its mount after timeout"),
    );
    expect(onNotice.mock.calls.flat().filter((text) => String(text).includes('rejected its mount'))).toHaveLength(1);
    expect(JSON.stringify(onNotice.mock.calls)).not.toContain('private factory detail');
  } finally {
    factory.release();
    await scope.dispose();
  }
});

it('keeps an abandoned factory and its late cleanup behind the same exclusive barrier', async () => {
  const scope = await PoServerScope.open('session');
  const factory = barrier();
  const cleanup = barrier();
  const late = vi.fn(() => cleanup.waiting);
  const next = build('reader');
  try {
    await scope.install(
      [
        build('reader', async (view) => {
          await factory.waiting;
          view.own(late);
        }),
      ],
      options,
    );
    expect(await scope.install([next], options)).toEqual([]);
    factory.release();
    await vi.waitFor(() => expect(late).toHaveBeenCalledTimes(1));
    expect(await scope.install([next], options)).toEqual([]);
    cleanup.release();
    await vi.waitFor(async () => expect(await scope.install([next], options)).toEqual(['reader']));
  } finally {
    factory.release();
    cleanup.release();
    await scope.dispose();
  }
});

it('closes after a bounded retire but waits for actual settlement before recovery', async () => {
  const { scope, store, dispose } = await served();
  const hold = barrier();
  const close = vi.fn();
  const next = build(voice, undefined, undefined, true);
  try {
    await scope.install([build(voice, undefined, { fetch: () => new Response(), close, retire: () => hold.waiting })]);
    await scope.apiHandler('voice')!.fetch(new Request('http://local/client/connect', { method: 'POST' }));
    expect(await scope.install([next], options)).toEqual([]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(store.blocked({ sessionId: 'one' })).toBe(true);
    expect(await scope.install([next], options)).toEqual([]);
    hold.release();
    await vi.waitFor(async () => expect(await scope.install([next], options)).toEqual([voice]));
    expect(store.blocked({ sessionId: 'one' })).toBe(true);
  } finally {
    hold.release();
    await dispose();
  }
});

it('does not restore a release-unaware probation recipe over pending hardware', async () => {
  const { scope, store, dispose } = await served();
  const mounted = vi.fn();
  try {
    await scope.install([build(voice, mounted)]);
    await scope.install(
      [
        {
          plugin: build(voice, undefined, undefined, true),
          declaration: {
            packageName: voice,
            entry: './index.ts',
            module: '/voice.mjs',
            scopes: ['session'],
            owners: [],
            required: true,
            contentRevision: '.po-snapshots/bad',
          },
        },
      ],
      { ...options, probation: { defectThreshold: 1 } },
    );
    const sessionId = 'one';
    store.require({ sessionId, retirementGeneration: store.begin({ sessionId }), obligation: 'device' });
    expect(scope.recordAttributedRejection(voice, 'bad')).toBe(true);
    await scope.install([]);
    expect(scope.loadedPackages()).toEqual([]);
    expect(mounted).toHaveBeenCalledTimes(1);
    expect(store.blocked({ sessionId })).toBe(true);
  } finally {
    await dispose();
  }
});

it('keeps demand activation retryable when the release barrier blocks first_install', async () => {
  const { scope, store, dispose } = await served();
  const mounted = vi.fn();
  const selection = { preset: 'coding', activeLayers: ['tools'] };
  try {
    await scope.bind(PoHeadlessHost, {
      forOwner() {
        return this;
      },
    } as never);
    await scope.install(
      [
        {
          plugin: build(voice, mounted),
          retained: true,
          initiallyEligible: false,
          declaration: {
            packageName: voice,
            entry: './index.ts',
            module: '/voice.mjs',
            scopes: ['session'],
            owners: [{ preset: 'coding', layer: 'tools' }],
            required: false,
          },
        },
      ],
      options,
    );
    const sessionId = 'one';
    const target = { sessionId, retirementGeneration: store.begin({ sessionId }), obligation: 'device' as const };
    store.require(target);
    expect(await scope.installDeferred(selection)).toEqual([]);
    expect(mounted).not.toHaveBeenCalled();
    expect(await store.recover({ ...target, ownerAuthorized: true, confirmLocalReset: true })).toBe(true);
    expect(await scope.installDeferred(selection)).toEqual([voice]);
  } finally {
    await dispose();
  }
});

it('retires structural holders before withdrawing an exclusive owner', async () => {
  const host = await PoServerScope.open('host');
  const session = await PoServerScope.open('session', host);
  const events: string[] = [];
  const plugin = scopePlugin(
    'held',
    (view) => () => {
      events.push(view.level);
    },
    { level: ['host', 'session'] },
  );
  const exclusive = {
    ...plugin,
    host: { ...plugin.host!, roots: plugin.host!.roots.map((root) => ({ ...root, exclusive: true })) },
  };
  try {
    await host.install([exclusive]);
    await session.install([exclusive]);
    await host.uninstall(['held']);
    expect(events).toEqual(['session', 'host']);
    expect(session.loadedPackages()).toEqual([]);
  } finally {
    await host.dispose();
  }
});

it('restores the owner and structural holder after a staged descendant failure', async () => {
  const host = await PoServerScope.open('host');
  const session = await PoServerScope.open('session', host);
  const events: string[] = [];
  const plugin = (version: string) => {
    const item = scopePlugin(
      'held',
      (view) => {
        events.push('start:' + version + ':' + view.level);
        if (view.level === 'session' && version === 'bad') throw new Error('child failed');
        return () => {
          events.push('stop:' + version + ':' + view.level);
        };
      },
      { level: ['host', 'session'] },
    );
    return { ...item, host: { ...item.host!, roots: item.host!.roots.map((root) => ({ ...root, exclusive: true })) } };
  };
  const initial = plugin('ok');
  try {
    await host.install([initial]);
    await session.install([initial]);
    await expect(host.reload([plugin('bad')])).rejects.toThrow('child failed');
    expect(events).toEqual([
      'start:ok:host',
      'start:ok:session',
      'stop:ok:session',
      'stop:ok:host',
      'start:bad:host',
      'start:bad:session',
      'stop:bad:host',
      'start:ok:host',
      'start:ok:session',
    ]);
    expect(session.loadedPackages()).toHaveLength(1);
  } finally {
    await host.dispose();
  }
});

it('rechecks pending proof before dependency reconciliation can restart legacy Voice', async () => {
  const { scope, store, dispose } = await served();
  const tag = defineServiceContract<number>('test/voice-driver', { scope: 'session' });
  const provider = (n: number) =>
    scopePlugin('driver', async (view) => {
      await view.provide(tag, n);
    });
  const mounted = vi.fn();
  const legacy = scopePlugin(voice, mounted, { inject: [tag] });
  const failed = vi.fn();
  try {
    await scope.install([provider(1)]);
    await scope.install([legacy]);
    expect(mounted).toHaveBeenCalledTimes(1);
    const sessionId = 'one';
    store.require({ sessionId, retirementGeneration: store.begin({ sessionId }), obligation: 'device' });
    await scope.install([provider(2)], { ...options, onPackageFailed: failed });
    await vi.waitFor(() =>
      expect(failed).toHaveBeenCalledWith(
        expect.objectContaining({ packageName: voice, stage: 'reconcile', reason: 'media_release_obligation_barrier' }),
      ),
    );
    expect(mounted).toHaveBeenCalledTimes(1);
    expect(scope.loadedPackages().map(({ packageName }) => packageName)).toEqual(['driver']);
  } finally {
    await dispose();
  }
});

it('does not remount legacy code if a failed candidate leaves a physical obligation', async () => {
  const { scope, store, dispose } = await served();
  const mounted = vi.fn();
  try {
    await scope.install([build(voice, mounted)]);
    const broken = build(
      voice,
      () => {
        const sessionId = 'one';
        store.require({ sessionId, retirementGeneration: store.begin({ sessionId }), obligation: 'device' });
        throw new Error('failed after acquisition');
      },
      undefined,
      true,
    );
    expect(await scope.install([broken], options)).toEqual([]);
    expect(mounted).toHaveBeenCalledTimes(1);
    expect(store.blocked({ sessionId: 'one' })).toBe(true);
  } finally {
    await dispose();
  }
});

it.each(['sync', 'async'])('reports a failed %s uninstall cleanup exactly once', async (mode) => {
  const { scope, dispose } = await served();
  const onNotice = vi.fn();
  const plugin = build('failed-cleanup', () => () => {
    const error = new Error('cleanup rejected');
    if (mode === 'sync') throw error;
    return Promise.reject(error);
  });
  try {
    expect(await scope.install([plugin], { onNotice })).toContain(plugin.name);
    await scope.uninstall([plugin.name]);
    expect(onNotice).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('cleanup rejected'));
  } finally {
    await dispose();
  }
});

it.each([false, true])(
  'reports a cleanup failure once after an abandoned late build (exclusive: %s)',
  async (exclusive) => {
    const scope = await PoServerScope.open('session');
    const factory = barrier();
    const onNotice = vi.fn();
    const release = vi.fn(async () => {
      throw new Error('cleanup rejected');
    });
    const root = defineRoot(
      // Acquisition cannot be interrupted, so the resource exists only after the mount was abandoned.
      Effect.acquireRelease(
        Effect.promise(() => factory.waiting),
        () => Effect.promise(release),
      ),
      { exclusive },
    );
    const plugin = defineEffectServerPlugin({ name: 'reader', session: { roots: [root], contributions: {} } });
    try {
      expect(await scope.install([plugin], { ...options, onNotice })).toEqual([]);
      factory.release();
      await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1));
      await scope.dispose();
      const failures = () =>
        onNotice.mock.calls.flat().filter((text) => /unresolved|cleanup rejected/.test(String(text)));
      await vi.waitFor(() => expect(failures()).toHaveLength(1));
    } finally {
      factory.release();
      await scope.dispose();
    }
  },
);

it('admits an exclusive successor once a disposal that outlived every wait settles', async () => {
  const scope = await PoServerScope.open('session');
  const hold = barrier();
  const mount = vi.fn();
  const next = build('reader', mount);
  try {
    await scope.install([build('reader', () => () => hold.waiting)]);
    vi.useFakeTimers();
    const removing = scope.uninstall(['reader']);
    await vi.advanceTimersByTimeAsync(120_000);
    await removing;
    expect(await scope.install([next], options)).toEqual([]);
    expect(mount).not.toHaveBeenCalled();
    hold.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(await scope.install([next], options)).toEqual(['reader']);
    expect(mount).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    hold.release();
    await scope.dispose();
  }
});
