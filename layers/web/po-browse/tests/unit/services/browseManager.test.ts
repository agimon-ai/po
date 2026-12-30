// @scaffold-generated
import { resolve, win32 } from 'node:path';

import type { BoundBrowserBacking, BoundBrowserBackingOptions, BoundBrowserRuntime } from '@agimon-ai/po-browse-tool';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createBrowseManager } from '../../../src/services/browseManager';
import { hostPaths } from '../../fixtures/hostPaths';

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
    canonicalDirectory: async (directory: string) => resolve(directory),
  };
}

const options = (profilesDirectory = '/po/integrations/unsendbox/browser-profiles/a') => ({
  profileName: 'work',
  profilesDirectory,
  allowedOrigins: ['https://example.com'],
  resolveSecret: async () => 'secret',
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createBrowseManager', () => {
  it('rejects Windows hub descendants but accepts profiles on another drive', async () => {
    const fake = fakeBackings();
    const manager = createBrowseManager({ ...hostPaths, ...win32 }, Effect.runPromise, {
      ...fake,
      hubProfilesDirectory: () => 'C:\\Hub',
      canonicalDirectory: async (directory) => directory,
    });
    await expect(manager.createBoundBrowser('a', options('c:\\hub\\work'))).rejects.toMatchObject({
      reason: 'browser_profile_invalid',
    });
    const view = await manager.createBoundBrowser('a', options('D:\\Hub\\work'));
    expect(fake.createBacking).toHaveBeenCalledOnce();
    await view.dispose();
  });

  it('joins a disposal in progress and fences old callers across a same-ID remount', async () => {
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const fake = fakeBackings(() => gate);
    const manager = createBrowseManager(hostPaths, Effect.runPromise, { ...fake, requireGeneration: true });
    const old = manager.mountSession('a');
    const first = await manager.createBoundBrowser('a', options(), old);
    const last = await manager.createBoundBrowser('a', options(), old);
    await first.dispose();
    expect(fake.closes).not.toHaveBeenCalled();
    const disposing = last.dispose();
    const done = vi.fn();
    const release = manager.releaseSession('a', old);
    expect(manager.releaseSession('a', old)).toBe(release);
    void release.then(done);
    const fresh = manager.mountSession('a');
    expect(fresh).not.toBe(old);
    await expect(manager.createBoundBrowser('a', options())).rejects.toMatchObject({
      reason: 'browser_session_closed',
    });
    await expect(manager.releaseSession('a')).rejects.toMatchObject({ reason: 'browser_session_closed' });
    await expect(manager.createBoundBrowser('a', options(), old)).rejects.toMatchObject({
      reason: 'browser_session_closed',
    });
    const next = manager.createBoundBrowser('a', options(), fresh);
    await vi.waitFor(() => expect(fake.closes).toHaveBeenCalledOnce());
    expect(done).not.toHaveBeenCalled();
    resume();
    await Promise.all([disposing, release, next]);
    await manager.releaseSession('a', old);
    expect(manager.snapshot()).toMatchObject([{ sessions: 1 }]);
    await manager.releaseSession('a', fresh);
    expect(fake.closes).toHaveBeenCalledTimes(2);
    expect(manager.snapshot()).toEqual([]);
  });

  it('gives two sessions on one profile directory views of one backing', async () => {
    const fake = fakeBackings();
    const manager = createBrowseManager(hostPaths, Effect.runPromise, fake);

    const [a, b] = await Promise.all([
      manager.createBoundBrowser('a', options()),
      manager.createBoundBrowser('b', options('/po/integrations/unsendbox/browser-profiles/x/../a')),
    ]);

    expect(fake.createBacking).toHaveBeenCalledOnce();
    expect(a).not.toBe(b);
    expect(manager.snapshot()).toEqual([
      {
        profileName: 'work',
        profilesDirectory: '/po/integrations/unsendbox/browser-profiles/a',
        sessions: 2,
        tabs: 0,
        state: 'open',
      },
    ]);
  });

  it('keeps the browser for the session that stays and closes it when the last one goes', async () => {
    const fake = fakeBackings();
    const manager = createBrowseManager(hostPaths, Effect.runPromise, fake);
    const a = await manager.createBoundBrowser('a', options());
    await manager.createBoundBrowser('b', options());

    await a.dispose();
    expect(fake.closes).not.toHaveBeenCalled();
    expect(manager.snapshot()).toMatchObject([{ sessions: 1, state: 'open' }]);

    await manager.releaseSession('b');
    expect(fake.closes).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(manager.snapshot()).toEqual([]));

    // The next session starts a fresh backing rather than a view of the closed one.
    await manager.createBoundBrowser('c', options());
    expect(fake.createBacking).toHaveBeenCalledTimes(2);
  });

  it('releases only the runtimes of the session that left', async () => {
    const fake = fakeBackings();
    const manager = createBrowseManager(hostPaths, Effect.runPromise, fake);
    await manager.createBoundBrowser('a', options());
    await manager.createBoundBrowser('a', options('/po/other'));
    await manager.createBoundBrowser('b', options());

    await manager.releaseSession('a');

    await vi.waitFor(() => expect(manager.snapshot()).toMatchObject([{ sessions: 1, state: 'open' }]));
    expect(fake.closes).toHaveBeenCalledOnce();
  });

  it('shares reordered identity settings but refuses changed values', async () => {
    const fake = fakeBackings();
    const manager = createBrowseManager(hostPaths, Effect.runPromise, fake);
    const first = await manager.createBoundBrowser('a', {
      ...options(),
      identity: { timezone: 'Europe/Paris', locale: 'fr-FR' },
    });
    const second = await manager.createBoundBrowser('b', {
      ...options(),
      identity: { locale: 'fr-FR', timezone: 'Europe/Paris' },
    });
    await expect(
      manager.createBoundBrowser('c', { ...options(), identity: { locale: 'en-US', timezone: 'Europe/Paris' } }),
    ).rejects.toMatchObject({ reason: 'browser_identity_mismatch' });
    expect(fake.createBacking).toHaveBeenCalledOnce();
    await first.dispose();
    await second.dispose();
  });

  it('refuses the hub profile storage, a second proxy, and a missing session', async () => {
    const fake = fakeBackings();
    const manager = createBrowseManager(hostPaths, Effect.runPromise, {
      ...fake,
      hubProfilesDirectory: () => '/home/.browse-tool/profiles',
    });

    await expect(manager.createBoundBrowser('a', options('/home/.browse-tool/profiles/'))).rejects.toMatchObject({
      reason: 'browser_profile_invalid',
    });
    await expect(manager.createBoundBrowser('', options())).rejects.toMatchObject({
      reason: 'browser_session_invalid',
    });
    await manager.createBoundBrowser('a', options());
    await expect(
      manager.createBoundBrowser('b', { ...options(), proxy: { server: 'http://proxy.test:8080' } }),
    ).rejects.toMatchObject({ reason: 'browser_identity_mismatch' });
    expect(fake.createBacking).toHaveBeenCalledOnce();
  });

  it('forgets a backing that could not be created, so the next attach tries again', async () => {
    const fake = fakeBackings();
    fake.createBacking.mockRejectedValueOnce(Object.assign(new Error('bad'), { reason: 'browser_profile_invalid' }));
    const manager = createBrowseManager(hostPaths, Effect.runPromise, fake);

    await expect(manager.createBoundBrowser('a', options())).rejects.toMatchObject({
      reason: 'browser_profile_invalid',
    });
    expect(manager.snapshot()).toEqual([]);
    await manager.createBoundBrowser('a', options());
    expect(manager.snapshot()).toMatchObject([{ sessions: 1 }]);
  });

  it('keeps a browser that failed to close in the snapshot and retries it', async () => {
    vi.useFakeTimers();
    let failing = true;
    const fake = fakeBackings(async () => {
      if (failing) throw Object.assign(new Error('still up'), { reason: 'browser_close_failed' });
    });
    const manager = createBrowseManager(hostPaths, Effect.runPromise, { ...fake, closeRetryMs: 1_000 });
    const a = await manager.createBoundBrowser('a', options());

    await expect(a.dispose()).rejects.toMatchObject({ reason: 'browser_close_failed' });
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.snapshot()).toMatchObject([{ sessions: 0, state: 'close_failed' }]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.closes).toHaveBeenCalledTimes(2);
    expect(manager.snapshot()).toMatchObject([{ state: 'close_failed' }]);

    failing = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fake.closes).toHaveBeenCalledTimes(3);
    expect(manager.snapshot()).toEqual([]);
    expect(fake.createBacking).toHaveBeenCalledOnce();
  });

  it('closes every browser on dispose, retries a failed one, and refuses new runtimes', async () => {
    let failing = true;
    const fake = fakeBackings(async () => {
      if (failing) throw Object.assign(new Error('still up'), { reason: 'browser_close_failed' });
    });
    const manager = createBrowseManager(hostPaths, Effect.runPromise, fake);
    const stuck = await manager.createBoundBrowser('a', options());
    await expect(stuck.dispose()).rejects.toThrow('still up');
    failing = false;
    await manager.createBoundBrowser('b', options('/po/other'));

    await manager.dispose();

    // One failed close, its retry on dispose, and the other browser's last view.
    expect(fake.closes).toHaveBeenCalledTimes(3);
    expect(manager.snapshot()).toEqual([]);
    await expect(manager.createBoundBrowser('c', options())).rejects.toMatchObject({
      reason: 'browser_manager_unavailable',
    });
  });
  it('waits for a closing backing before returning a new view', async () => {
    let finish!: () => void;
    const fake = fakeBackings(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const manager = createBrowseManager(hostPaths, Effect.runPromise, fake);
    const a = await manager.createBoundBrowser('a', options());
    const closing = a.dispose();
    await vi.waitFor(() => expect(fake.closes).toHaveBeenCalledOnce());
    let attached = false;
    const next = manager.createBoundBrowser('b', options()).then((view) => {
      attached = true;
      return view;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(attached).toBe(false);
    expect(fake.createBacking).toHaveBeenCalledOnce();
    finish();
    await closing;
    await next;
    expect(fake.createBacking).toHaveBeenCalledTimes(2);
    expect(manager.snapshot()).toMatchObject([{ sessions: 1, state: 'open' }]);
  });

  it('shares concurrent probes but retries after both rejection and success', async () => {
    const fake = fakeBackings();
    const canonicalDirectory = vi.fn(fake.canonicalDirectory).mockRejectedValueOnce(new Error('unavailable'));
    const manager = createBrowseManager(hostPaths, Effect.runPromise, { ...fake, canonicalDirectory });
    const attempt = (id: string) =>
      expect(manager.createBoundBrowser(id, options(fake.hubProfilesDirectory()))).rejects.toMatchObject({
        reason: 'browser_profile_invalid',
      });
    await Promise.all([attempt('a'), attempt('b')]);
    expect(canonicalDirectory).toHaveBeenCalledTimes(1);
    await attempt('c');
    await attempt('d');
    expect(canonicalDirectory).toHaveBeenCalledTimes(3);
    expect(fake.createBacking).not.toHaveBeenCalled();
  });

  it('coalesces concurrent leases, bounds pending admission and admits a different session', async () => {
    const fake = fakeBackings();
    const manager = createBrowseManager(hostPaths, Effect.runPromise, fake);
    const acquire = () => manager.createBoundBrowser('a', options());
    const leases = Array.from({ length: 64 }, acquire);
    await expect(acquire()).rejects.toMatchObject({ reason: 'browser_queue_full' });
    const other = manager.createBoundBrowser('b', options());
    await Promise.all([...leases, other]);
    expect(fake.created).toHaveLength(1);
    expect(manager.snapshot()).toMatchObject([{ sessions: 2 }]);
    await manager.dispose();
    expect(fake.closes).toHaveBeenCalledOnce();
  });

  it('refuses reserved profile names and canonical descendants of hub storage', async () => {
    const fake = fakeBackings();
    const manager = createBrowseManager(hostPaths, Effect.runPromise, {
      ...fake,
      canonicalDirectory: async (path) =>
        path === '/alias' ? fake.hubProfilesDirectory() + '/po-shared-search/data' : path,
    });
    await expect(
      manager.createBoundBrowser('a', { ...options(), profileName: 'po-shared-search' }),
    ).rejects.toMatchObject({ reason: 'browser_profile_invalid' });
    await expect(manager.createBoundBrowser('a', options('/alias'))).rejects.toMatchObject({
      reason: 'browser_profile_invalid',
    });
    expect(fake.createBacking).not.toHaveBeenCalled();
  });

  it('refuses aliases of hub storage after filesystem canonicalization', async () => {
    const fake = fakeBackings();
    const manager = createBrowseManager(hostPaths, Effect.runPromise, {
      ...fake,
      canonicalDirectory: async () => '/real/hub',
    });
    await expect(manager.createBoundBrowser('a', options('/alias/hub'))).rejects.toMatchObject({
      reason: 'browser_profile_invalid',
    });
    expect(fake.createBacking).not.toHaveBeenCalled();
  });

  it('fences a create still waiting for its backing when the session ends', async () => {
    const fake = fakeBackings();
    let admit!: () => void;
    const gate = new Promise<void>((resolve) => {
      admit = resolve;
    });
    const manager = createBrowseManager(hostPaths, Effect.runPromise, {
      ...fake,
      createBacking: async (input) => {
        await gate;
        return fake.createBacking(input);
      },
    });
    const creating = manager.createBoundBrowser('a', options());
    const rejected = expect(creating).rejects.toMatchObject({ reason: 'browser_session_closed' });
    await Promise.resolve();
    const releasing = manager.releaseSession('a');
    expect(manager.releaseSession('a')).toBe(releasing);
    admit();
    await rejected;
    await releasing;
    expect(manager.snapshot()).toEqual([]);
  });

  it('retains failed activation drains and permits a later dispose to retry', async () => {
    let failing = true;
    const fake = fakeBackings(async () => {
      if (failing) throw new Error('still up');
    });
    const manager = createBrowseManager(hostPaths, Effect.runPromise, fake);
    await manager.createBoundBrowser('a', options());
    await expect(manager.dispose()).rejects.toThrow('still up');
    expect(manager.snapshot()).toMatchObject([{ sessions: 0, state: 'close_failed' }]);
    await expect(manager.createBoundBrowser('b', options())).rejects.toMatchObject({
      reason: 'browser_manager_unavailable',
    });
    failing = false;
    await manager.dispose();
    expect(manager.snapshot()).toEqual([]);
  });
});
