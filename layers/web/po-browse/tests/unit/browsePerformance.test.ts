import type { BoundBrowserBacking, BoundBrowserBackingOptions, BoundBrowserRuntime } from '@agimon-ai/po-browse-tool';
import type { PoHubChannelHost, PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import { Effect } from 'effect';
import { Base64 } from 'effect/encoding';
import { expect, it, vi } from 'vitest';

import { createBrowseActivityChannel } from '../../src/extensions/workspaces/sessions/(backend)/channel/_lib/browse-activity.server';
import { createBrowseFrameMethod } from '../../src/extensions/workspaces/sessions/(backend)/method/_lib/browse-methods.server';
import { createBrowseManager } from '../../src/services/browseManager';
import { serveBrowseProfiles } from '../../src/services/browseProfiles';
import { createBrowseHost } from '../../src/services/browseRuntime';
import type { DaemonClient } from '../../src/services/daemonClient';
import { createProfileBrowser } from '../../src/services/profileBrowserAdapter';
import { fakeBrowseRuntime } from '../fixtures/fakeBrowseRuntime';
import { hostPaths } from '../fixtures/hostPaths';

vi.mock(import('effect/encoding'), async (original) => {
  const actual = await original();
  return { ...actual, Base64: { ...actual.Base64, encode: vi.fn(actual.Base64.encode) } };
});

// Run explicitly on the same host before and after each wave. Timings are evidence, not CI thresholds.
it.runIf(process.env.PO_BROWSE_BENCH === '1')('measures local browse work with synthetic fixtures', async () => {
  const results: Record<string, unknown> = {};
  async function sample(name: string, work: () => unknown) {
    const times: number[] = [];
    for (let i = 0; i < 55; i++) {
      const start = performance.now();
      await work();
      if (i >= 5) times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    results[name] = { samples: times.length, p50Ms: times[24], p95Ms: times[47] };
  }

  for (const count of [1, 10, 50]) {
    const sessions = Array.from({ length: count }, (_, i) => String(i));
    const fakeManager = fakeBackings();
    const canonical = vi.fn(fakeManager.canonicalDirectory);
    const heap = process.memoryUsage().heapUsed;
    const cold = performance.now();
    const lifecycle = createBrowseManager(hostPaths, Effect.runPromise, {
      ...fakeManager,
      canonicalDirectory: canonical,
    });
    const acquire = () =>
      Promise.all(
        sessions.map((id) =>
          lifecycle.createBoundBrowser(id, {
            profilesDirectory: '/private',
            profileName: 'fixture',
            allowedOrigins: [],
            resolveSecret: async () => '',
          }),
        ),
      );
    // Keep cold leases open so warm batches use an active backing.
    await acquire();
    const coldMs = performance.now() - cold;
    const coldCreations = fakeManager.created.length;
    const coldReads = canonical.mock.calls.length;
    await sample(`warmAcquireDispose/${count}`, async () => {
      const leases = await acquire();
      await Promise.all(leases.map((lease) => lease.dispose()));
    });
    const heapDeltaBytes = process.memoryUsage().heapUsed - heap;
    const cleanupStart = performance.now();
    await Promise.all(sessions.map((id) => lifecycle.releaseSession(id)));
    await lifecycle.dispose();
    results[`lifecycle/${count}`] = {
      coldMs,
      coldCreations,
      coldReads,
      creations: fakeManager.created.length,
      canonicalReads: canonical.mock.calls.length,
      heapDeltaBytes,
      closes: fakeManager.closes.mock.calls.length,
      cleanupMs: performance.now() - cleanupStart,
    };
    expect(coldCreations).toBe(1);
    expect(fakeManager.closes).toHaveBeenCalledTimes(1);

    const { runtime, fake } = fakeBrowseRuntime();
    const close = vi.fn(async () => undefined);
    fake.pageRegistry.findByOwner.mockReturnValue(
      Array.from({ length: count }, (_, i) => ({
        id: String(i),
        ownerId: 'po-s1',
        page: { close, isClosed: () => false },
      })),
    );
    const host = createBrowseHost(runtime);
    await sample(`ownedCleanup/${count}`, () => host.closeOwnedPages('s1'));
    results[`closeCalls/${count}`] = close.mock.calls.length;
    await host.shutdown();
  }

  const { runtime, fake } = fakeBrowseRuntime();
  fake.pageRegistry.get.mockReturnValue({ id: 'hung', ownerId: 'po-s1' });
  const host = createBrowseHost(runtime);
  void host.runPage('po-s1', 'hung', () => new Promise<void>(() => undefined));
  const cleanup = host.closeOwnedPages('s1');
  results.rawHungCleanup = await Promise.race([
    cleanup.then(() => 'settled'),
    new Promise((resolve) => setTimeout(() => resolve('pending after 25 ms'), 25)),
  ]);
  await host.shutdown();

  const bytes = Buffer.alloc(128 * 1024);
  const encode = vi.mocked(Base64.encode).mockClear();
  try {
    for (const count of [1, 2, 8]) {
      let handler!: (input: { tabId: string }) => Promise<unknown>;
      const fetchFrame = vi.fn(async () => ({ state: 'ok', bytes, contentType: 'image/jpeg' }) as const);
      createBrowseFrameMethod(
        { context: { sessionId: 's1', cwd: '/fixture' } } as never,
        { fetchFrame } as unknown as DaemonClient,
      ).register({
        registerMethod: (_definition: unknown, next: typeof handler) => {
          handler = next;
          return { mounted: true, dispose() {} };
        },
      } as never);
      encode.mockClear();
      await sample(`jpeg/${count}`, () => Promise.all(Array.from({ length: count }, () => handler({ tabId: 'p' }))));
      results[`jpegCalls/${count}`] = {
        reads: fetchFrame.mock.calls.length,
        encodes: encode.mock.calls.length,
      };
    }
  } finally {
    encode.mockRestore();
  }

  for (const viewers of [0, 1, 8]) {
    const listBrowsers = vi.fn(async () => [
      {
        id: 'b',
        headless: true,
        pages: Array.from({ length: 50 }, (_, i) => ({
          id: String(i),
          title: 'fixture',
          url: 'https://example.test/',
          current: i === 0,
          lastAccessedAt: 1,
        })),
      },
    ]);
    const subscribe = () => () => undefined;
    const source = createBrowseActivityChannel({
      client: { listBrowsers } as unknown as DaemonClient,
      now: () => 1,
    }).start({ publish() {}, directEvents: { subscribe } } as unknown as PoHubChannelHost);
    const scope = { sessionId: 's1', cwd: '/fixture' } as PoHubSessionScope;
    source.sessionAdded!(scope);
    const stringify = vi.spyOn(JSON, 'stringify');
    try {
      await sample(`activity/${viewers}`, async () => {
        source.viewerChanged!(scope, false);
        for (let i = 0; i < viewers; i++) source.viewerChanged!(scope, true);
        await new Promise<void>((resolve) => setImmediate(resolve));
      });
      results[`activityCalls/${viewers}`] = {
        reads: listBrowsers.mock.calls.length,
        serializations: stringify.mock.calls.length,
      };
    } finally {
      stringify.mockRestore();
      source.close();
    }
  }

  const profile = createProfileBrowser(
    () =>
      ({
        readSelection: () => ({ generation: 1, signal: new AbortController().signal }),
        resolveSecret: async () => '',
        resolveProxySecret: async () => '',
      }) as never,
  );
  const policy = profile.policy(new AbortController().signal)!;
  for (let i = 0; i < 12; i++) policy.onResolved?.(`synthetic value ${i} & quote "`);
  await sample('redact/100', () => {
    for (let i = 0; i < 100; i++)
      expect(profile.redact('output synthetic value 1 & quote "')).toBe('output [redacted]');
  });

  const canonicalDirectory = vi.fn(async (path: string) => path);
  const manager = createBrowseManager(hostPaths, Effect.runPromise, {
    canonicalDirectory,
    hubProfilesDirectory: () => '/hub',
  });
  await sample('canonicalize/8', () =>
    Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        manager.createBoundBrowser(String(i), {
          profilesDirectory: '/hub',
          profileName: 'fixture',
          allowedOrigins: [],
          resolveSecret: async () => '',
        }),
      ),
    ),
  );
  results.canonicalCalls = canonicalDirectory.mock.calls.length;
  await manager.dispose();

  const store = { list: vi.fn(async () => []), delete: vi.fn(async () => undefined) };
  const list = new Request('https://po.test/profiles');
  const remove = new Request('https://po.test/profiles/fixture', { method: 'DELETE' });
  await sample('profiles/listAndDeniedDelete', async () => {
    await serveBrowseProfiles(store, list);
    await serveBrowseProfiles(store, remove);
  });
  results.profileCalls = { list: store.list.mock.calls.length, delete: store.delete.mock.calls.length };
  console.info(JSON.stringify(results, null, 2));
});
/** A backing with no browser behind it: counts views and runs `close` when the last one goes. */
function fakeBackings(close: () => Promise<void> = async () => undefined) {
  const created: BoundBrowserBackingOptions[] = [];
  const closes = vi.fn(close);
  const createBacking = vi.fn(async (options: BoundBrowserBackingOptions): Promise<BoundBrowserBacking> => {
    created.push(options);
    let views = 0;
    let closed = false;
    const shutdown = async () => {
      if (closed) return;
      await closes();
      closed = true;
    };
    return {
      get views() {
        return views;
      },
      tabs: 0,
      view(viewOptions) {
        views += 1;
        let disposed: Promise<void> | undefined;
        const runtime: BoundBrowserRuntime = {
          tools: [],
          execute: async () => ({ content: [] }),
          dispose() {
            if (disposed) return disposed;
            disposed = (async () => {
              await Promise.resolve();
              views -= 1;
              if (views === 0) await shutdown();
            })();
            viewOptions.onDispose?.(disposed);
            return disposed;
          },
        };
        return runtime;
      },
      close: shutdown,
    };
  });
  return {
    createBacking,
    created,
    closes,
    hubProfilesDirectory: () => '/home/.browse-tool/profiles',
    canonicalDirectory: async (directory: string) => directory,
  };
}
