import { join } from 'node:path';

import { hostPaths } from '../../fixtures/hostPaths';

function expectedPartitionDir(baseDir: string, environmentId: string): string {
  const bytes = new TextEncoder().encode(environmentId);
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return join(baseDir, 'environments', `env-${hex}`);
}
import type { PoBrowserSessionService } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createBrowseManager } from '../../../src/services/browseManager';
import { createEdgeBrowserNamespace } from '../../../src/services/edgeBrowserNamespace';
import type {
  EdgeBrowserEnvironmentBinding,
  EdgeBrowserEnvironmentGuard,
} from '../../../src/services/edgeBrowserNamespace/type';
import { createProfileBrowser } from '../../../src/services/profileBrowserAdapter';
import type { EnvironmentBindingView } from '../../../src/services/profileBrowserAdapter/type';

const run = <A, E>(program: Effect.Effect<A, E>, options?: Effect.RunOptions) => Effect.runPromise(program, options);

function makeFakeBacking() {
  let views = 0;
  const close = vi.fn(async () => undefined);
  const viewDisposes: Array<ReturnType<typeof vi.fn>> = [];
  const backing = {
    get views() {
      return views;
    },
    tabs: 0,
    view(viewOptions: { onDispose?: (outcome: Promise<void>) => void }) {
      views += 1;
      const dispose = vi.fn(async () => {
        views -= 1;
        const outcome = Promise.resolve();
        viewOptions.onDispose?.(outcome);
        await outcome;
      });
      viewDisposes.push(dispose);
      return {
        tools: [],
        execute: vi.fn(async () => ({ content: [] })),
        dispose,
      };
    },
    close,
  };
  return { backing, close, viewDisposes };
}

describe('browseManager environment partitioning', () => {
  it('partitions backing cache keys by [partitionedDirectory, environmentId, profileName] and keeps hub containment', async () => {
    const created: Array<{
      profilesDirectory: string;
      environmentId?: string;
      backing: ReturnType<typeof makeFakeBacking>;
    }> = [];
    const manager = createBrowseManager(hostPaths, run, {
      canonicalDirectory: async (dir) => dir,
      hubProfilesDirectory: () => '/hub/profiles',
      createBacking: async (opts) => {
        const fake = makeFakeBacking();
        created.push({ profilesDirectory: opts.profilesDirectory, environmentId: opts.environmentId, backing: fake });
        return fake.backing;
      },
    });

    // Reject hub profiles even when environmentId is supplied.
    await expect(
      manager.createBoundBrowser('s1', {
        profileName: 'work',
        profilesDirectory: '/hub/profiles/sub',
        environmentId: 'env-a',
        allowedOrigins: ['https://example.test'],
        resolveSecret: async () => 'x',
      }),
    ).rejects.toMatchObject({ reason: 'browser_profile_invalid' });

    // Reject invalid environmentId.
    await expect(
      manager.createBoundBrowser('s1', {
        profileName: 'work',
        profilesDirectory: '/users/profiles',
        environmentId: '   ',
        allowedOrigins: ['https://example.test'],
        resolveSecret: async () => 'x',
      }),
    ).rejects.toMatchObject({ reason: 'browser_profile_invalid' });

    const gen1 = manager.mountSession('s1');
    const gen2 = manager.mountSession('s2');

    // Session 1 and Session 2 share the same backing in env-a.
    const viewS1A = await manager.createBoundBrowser(
      's1',
      {
        profileName: 'work',
        profilesDirectory: '/users/profiles',
        environmentId: 'env-a',
        allowedOrigins: ['https://example.test'],
        resolveSecret: async () => 'x',
      },
      gen1,
    );
    const viewS2A = await manager.createBoundBrowser(
      's2',
      {
        profileName: 'work',
        profilesDirectory: '/users/profiles',
        environmentId: 'env-a',
        allowedOrigins: ['https://example.test'],
        resolveSecret: async () => 'x',
      },
      gen2,
    );
    expect(created).toHaveLength(1);
    expect(created[0]?.profilesDirectory).toBe('/users/profiles');
    expect(created[0]?.environmentId).toBe('env-a');

    // Session 1 in env-b gets a completely separate backing.
    const viewS1B = await manager.createBoundBrowser(
      's1',
      {
        profileName: 'work',
        profilesDirectory: '/users/profiles',
        environmentId: 'env-b',
        allowedOrigins: ['https://example.test'],
        resolveSecret: async () => 'x',
      },
      gen1,
    );
    expect(created).toHaveLength(2);
    expect(created[1]?.environmentId).toBe('env-b');

    const snap = manager.snapshot();
    expect(snap.map((e) => e.profilesDirectory)).toEqual([
      expectedPartitionDir('/users/profiles', 'env-a'),
      expectedPartitionDir('/users/profiles', 'env-b'),
    ]);

    // Releasing session 1 must NOT close session 2's browser in env-a.
    await manager.releaseSession('s1', gen1);
    expect(created[0]?.backing.backing.views).toBe(1);
    expect(created[1]?.backing.backing.views).toBe(0);
    expect(created[0]?.backing.close).not.toHaveBeenCalled();
    expect(manager.snapshot().map((entry) => ({ dir: entry.profilesDirectory, sessions: entry.sessions }))).toEqual([
      { dir: expectedPartitionDir('/users/profiles', 'env-a'), sessions: 1 },
    ]);
    expect([viewS1A, viewS2A, viewS1B]).toHaveLength(3);

    await manager.dispose();
  });
});

describe('createProfileBrowser environment fencing', () => {
  it('fences selection and stale state across A -> B -> A and missed notifications', () => {
    const invalidate = vi.fn();
    let ctrlA1 = new AbortController();
    let env: EnvironmentBindingView | undefined = {
      environmentId: 'env-a',
      generation: 1,
      signal: ctrlA1.signal,
      current: () => !ctrlA1.signal.aborted,
    };
    const browser = createProfileBrowser(
      () => undefined,
      invalidate,
      () => env,
    );

    const selA1 = browser.selection!();
    browser.opened();
    expect(selA1.current()).toBe(true);
    expect(browser.stale).toBe(false);

    // Switch A -> B via abort notification.
    const ctrlB = new AbortController();
    ctrlA1.abort(new Error('switch to B'));
    env = {
      environmentId: 'env-b',
      generation: 2,
      signal: ctrlB.signal,
      current: () => !ctrlB.signal.aborted,
    };
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(selA1.current()).toBe(false);
    expect(browser.stale).toBe(true);

    browser.released();
    browser.opened();
    expect(browser.stale).toBe(false);

    // Switch B -> A (missed notification: no abort fired on ctrlB, only generation advances to 3!).
    ctrlA1 = new AbortController();
    env = {
      environmentId: 'env-a',
      generation: 3,
      signal: ctrlA1.signal,
      current: () => !ctrlA1.signal.aborted,
    };
    expect(browser.stale).toBe(true);
    expect(selA1.current()).toBe(false);
  });
});

describe('edgeBrowserNamespace environment isolation and fencing', () => {
  function fakeBrowser(): PoBrowserSessionService {
    return {
      abiVersion: 1,
      navigate: vi.fn(async ({ url }) => ({ pageId: 'p1', url, title: 'ok' })),
      snapshot: vi.fn(async () => ({
        pageId: 'p1',
        url: 'https://a.test',
        title: 'ok',
        text: '',
        aria: '',
        links: [],
        truncated: false,
      })),
      click: vi.fn(async () => ({ pageId: 'p1', url: 'https://a.test', title: 'ok' })),
      fill: vi.fn(async () => ({ pageId: 'p1', url: 'https://a.test', title: 'ok' })),
      pressKey: vi.fn(async () => ({ pageId: 'p1', url: 'https://a.test', title: 'ok' })),
      screenshot: vi.fn(async () => ({
        pageId: 'p1',
        url: 'https://a.test',
        title: 'ok',
        data: 'abc',
        mimeType: 'image/png' as const,
      })),
      listPages: vi.fn(async () => []),
      closePage: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      liveView: vi.fn(async () => ({ url: 'https://live.test', expiresAt: 'later' })),
      handoff: vi.fn(async () => ({ handoffId: 'h1', liveViewUrl: 'https://live.test', expiresAt: 'later' })),
      handoffStatus: vi.fn(async () => ({ state: 'done' as const })),
    };
  }

  function makeRun() {
    const controller = new AbortController();
    return {
      sessionId: 's1',
      caller: 'main' as const,
      interaction: 'interactive' as const,
      signal: controller.signal,
      onDispose: () => undefined,
      emitImage: vi.fn(() => ({ emitted: true as const })),
    };
  }

  it('fails closed when remote adapter cannot guarantee environment isolation', async () => {
    const browser = fakeBrowser();
    const env: EdgeBrowserEnvironmentGuard = {
      supportsEnvironmentIsolation: false,
      resolve: async () => ({ environmentId: 'env-a', generation: 1, signal: new AbortController().signal }),
      isCurrent: () => true,
    };
    const ns = createEdgeBrowserNamespace({ sessionId: 's1', browser, environment: env, notify: () => undefined });
    const api = ns.bind(makeRun()) as { navigate(input: { url: string }): Promise<unknown> };

    await expect(api.navigate({ url: 'https://example.test' })).rejects.toThrow(/isolation/i);
    expect(browser.navigate).not.toHaveBeenCalled();
  });

  it('discards late results when environment switches mid-flight (A -> B -> A)', async () => {
    let resolveNav!: (value: { pageId: string; url: string; title: string }) => void;
    const browser = fakeBrowser();
    browser.navigate = vi.fn(
      () =>
        new Promise<{ pageId: string; url: string; title: string }>((resolve) => {
          resolveNav = resolve;
        }),
    );

    let active: EdgeBrowserEnvironmentBinding = {
      environmentId: 'env-a',
      generation: 1,
      signal: new AbortController().signal,
    };
    const env: EdgeBrowserEnvironmentGuard = {
      supportsEnvironmentIsolation: true,
      resolve: async () => active,
      isCurrent: (bound) =>
        active.environmentId === bound.environmentId && active.generation === bound.generation && !bound.signal.aborted,
    };

    const ns = createEdgeBrowserNamespace({ sessionId: 's1', browser, environment: env, notify: () => undefined });
    const api = ns.bind(makeRun()) as { navigate(input: { url: string }): Promise<unknown> };

    const pending = api.navigate({ url: 'https://example.test' });
    // Wait for resolve() to start navigate().
    await vi.waitFor(() => expect(browser.navigate).toHaveBeenCalledTimes(1));

    // Switch A (gen 1) -> B (gen 2) -> A (gen 3) before navigate resolves.
    active = { environmentId: 'env-b', generation: 2, signal: new AbortController().signal };
    active = { environmentId: 'env-a', generation: 3, signal: new AbortController().signal };

    resolveNav({ pageId: 'p1', url: 'https://example.test', title: 'stale A' });
    await expect(pending).rejects.toThrow(/environment changed/i);
  });
});
