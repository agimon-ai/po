/**
 * PageRegistry Tests
 */

import type { Browser, BrowserContext, Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeAsyncContext } from '../../src/container/index';
import { PageRegistry } from '../../src/services/PageRegistry';
import { bindOwnerAsyncContext, runWithOwner } from '../../src/utils/ownerContext';

bindOwnerAsyncContext(nodeAsyncContext());

function createMockPage(url = 'https://example.com', title = 'Example'): Page & { _triggerClose: () => void } {
  const closeHandlers: Array<() => void> = [];
  return {
    url: () => url,
    title: async () => title,
    once: (event: string, handler: () => void) => {
      if (event === 'close') {
        closeHandlers.push(handler);
      }
    },
    _triggerClose: () => {
      for (const handler of closeHandlers) {
        handler();
      }
    },
  } as unknown as Page & { _triggerClose: () => void };
}

function createMockBrowser(): Browser {
  return {} as Browser;
}

function createMockContext(): BrowserContext {
  return {} as BrowserContext;
}

describe('PageRegistry', () => {
  let registry: PageRegistry;

  beforeEach(() => {
    registry = new PageRegistry();
  });

  it('coalesces private activity and fences callbacks from detached viewers', async () => {
    const listener = vi.fn();
    const other = vi.fn();
    const detach = registry.subscribeActivity('a', listener);
    const release = registry.subscribeActivity('b', other);
    const id = await registry.register({
      page: createMockPage(),
      context: createMockContext(),
      browserId: 'b1',
      ownerId: 'a',
    });
    expect(listener).toHaveBeenCalledExactlyOnceWith();
    for (let n = 0; n < 1000; n++) registry.touchPage(id);
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(2);
    await registry.updateMetadata(id);
    expect(listener).toHaveBeenCalledTimes(2);
    registry.remove(id);
    detach();
    detach();
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(other).not.toHaveBeenCalled();
    release();
  });

  describe('register', () => {
    it('should register a page and return an id', async () => {
      const page = createMockPage();
      const browser = createMockBrowser();
      const context = createMockContext();

      const id = await registry.register({ page, browser, context, browserId: 'browser-1' });

      expect(id).toBe('page-1');
      expect(registry.list()).toHaveLength(1);
    });

    it('should register page with profile name', async () => {
      const page = createMockPage();
      const browser = createMockBrowser();
      const context = createMockContext();

      const id = await registry.register({
        page,
        browser,
        context,
        browserId: 'browser-1',
        profileName: 'default',
      });

      const entry = registry.get(id);
      expect(entry?.profileName).toBe('default');
    });

    it('should increment page id counter', async () => {
      const browser = createMockBrowser();
      const context = createMockContext();

      const id1 = await registry.register({
        page: createMockPage(),
        browser,
        context,
        browserId: 'browser-1',
      });
      const id2 = await registry.register({
        page: createMockPage(),
        browser,
        context,
        browserId: 'browser-1',
      });

      expect(id1).toBe('page-1');
      expect(id2).toBe('page-2');
    });
  });

  describe('get', () => {
    it('should return undefined for non-existent id', () => {
      const entry = registry.get('non-existent');
      expect(entry).toBeUndefined();
    });

    it('should return page entry for valid id', async () => {
      const page = createMockPage('https://test.com', 'Test Page');
      const browser = createMockBrowser();
      const context = createMockContext();
      const id = await registry.register({ page, browser, context, browserId: 'browser-1' });

      const entry = registry.get(id);

      expect(entry).toBeDefined();
      expect(entry?.url).toBe('https://test.com');
      expect(entry?.title).toBe('Test Page');
    });
  });

  describe('remove', () => {
    it('should remove page from registry', async () => {
      const page = createMockPage();
      const browser = createMockBrowser();
      const context = createMockContext();
      const id = await registry.register({ page, browser, context, browserId: 'browser-1' });

      registry.remove(id);

      expect(registry.get(id)).toBeUndefined();
    });
  });

  describe('list', () => {
    it('should return all registered pages', async () => {
      const browser = createMockBrowser();
      const context = createMockContext();

      await registry.register({ page: createMockPage(), browser, context, browserId: 'b1' });
      await registry.register({ page: createMockPage(), browser, context, browserId: 'b1' });
      await registry.register({ page: createMockPage(), browser, context, browserId: 'b1' });

      const list = registry.list();

      expect(list).toHaveLength(3);
    });
  });

  describe('findByBrowser', () => {
    it('should filter pages by browser id', async () => {
      const browser = createMockBrowser();
      const context = createMockContext();

      await registry.register({ page: createMockPage(), browser, context, browserId: 'browser-1' });
      await registry.register({ page: createMockPage(), browser, context, browserId: 'browser-2' });
      await registry.register({ page: createMockPage(), browser, context, browserId: 'browser-1' });

      const filtered = registry.findByBrowser('browser-1');

      expect(filtered).toHaveLength(2);
    });
  });

  describe('findByProfile', () => {
    it('should filter pages by profile name', async () => {
      const browser = createMockBrowser();
      const context = createMockContext();

      await registry.register({
        page: createMockPage(),
        browser,
        context,
        browserId: 'b1',
        profileName: 'work',
      });
      await registry.register({
        page: createMockPage(),
        browser,
        context,
        browserId: 'b2',
        profileName: 'personal',
      });
      await registry.register({
        page: createMockPage(),
        browser,
        context,
        browserId: 'b3',
        profileName: 'work',
      });

      const filtered = registry.findByProfile('work');

      expect(filtered).toHaveLength(2);
    });
  });

  describe('findByOwner', () => {
    it('captures the owner from register options and filters by it', async () => {
      const browser = createMockBrowser();
      const context = createMockContext();

      await registry.register({ page: createMockPage(), browser, context, browserId: 'b1', ownerId: 'owner-A' });
      await registry.register({ page: createMockPage(), browser, context, browserId: 'b2', ownerId: 'owner-B' });
      await registry.register({ page: createMockPage(), browser, context, browserId: 'b3', ownerId: 'owner-A' });

      expect(registry.findByOwner('owner-A')).toHaveLength(2);
      expect(registry.findByOwner('owner-B')).toHaveLength(1);
      expect(registry.findByOwner('owner-C')).toHaveLength(0);
    });

    it('captures the ambient owner from AsyncLocalStorage when not passed explicitly', async () => {
      const browser = createMockBrowser();
      const context = createMockContext();

      const id = await runWithOwner('ambient-owner', () =>
        registry.register({ page: createMockPage(), browser, context, browserId: 'b1' }),
      );

      expect(registry.get(id)?.ownerId).toBe('ambient-owner');
      expect(registry.findByOwner('ambient-owner')).toHaveLength(1);
    });
  });

  describe('updateMetadata', () => {
    it('should update page url and title', async () => {
      let currentUrl = 'https://initial.com';
      let currentTitle = 'Initial';
      const page = {
        url: () => currentUrl,
        title: async () => currentTitle,
        once: vi.fn(),
      } as unknown as Page;

      const id = await registry.register({
        page,
        browser: createMockBrowser(),
        context: createMockContext(),
        browserId: 'b1',
      });

      currentUrl = 'https://updated.com';
      currentTitle = 'Updated';

      await registry.updateMetadata(id);

      const entry = registry.get(id);
      expect(entry?.url).toBe('https://updated.com');
      expect(entry?.title).toBe('Updated');
    });
  });

  describe('clear', () => {
    it('should remove all pages', async () => {
      const browser = createMockBrowser();
      const context = createMockContext();

      await registry.register({ page: createMockPage(), browser, context, browserId: 'b1' });
      await registry.register({ page: createMockPage(), browser, context, browserId: 'b1' });

      registry.clear();

      expect(registry.list()).toHaveLength(0);
    });

    it('should keep page ids monotonic so cleared ids are never reused', async () => {
      const browser = createMockBrowser();
      const context = createMockContext();

      await registry.register({ page: createMockPage(), browser, context, browserId: 'b1' });

      registry.clear();

      const id = await registry.register({ page: createMockPage(), browser, context, browserId: 'b1' });
      expect(id).toBe('page-2');
    });
  });

  describe('auto-cleanup on page close', () => {
    it('should remove page when it closes', async () => {
      const page = createMockPage();
      const browser = createMockBrowser();
      const context = createMockContext();
      const id = await registry.register({ page, browser, context, browserId: 'b1' });

      page._triggerClose();

      expect(registry.get(id)).toBeUndefined();
    });

    it('reports a failed onClose callback and still removes the page', async () => {
      const log = vi.fn();
      const loggingRegistry = new PageRegistry(undefined, { logger: { log } });
      const page = createMockPage();
      const failure = new Error('close callback failed');
      const removed = vi.fn();
      loggingRegistry.onRemoved = removed;
      const id = await loggingRegistry.register({
        page,
        context: createMockContext(),
        browserId: 'b1',
        onClose: () => {
          throw failure;
        },
      });
      page._triggerClose();
      expect(log).toHaveBeenCalledWith('warn', `[PageRegistry] onClose failed for ${id}`, { exception: failure });
      expect(loggingRegistry.get(id)).toBeUndefined();
      expect(removed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id }));
    });

    it('should call onClose callback when page closes', async () => {
      const page = createMockPage();
      const onClose = vi.fn();
      const id = await registry.register({
        page,
        browser: createMockBrowser(),
        context: createMockContext(),
        browserId: 'b1',
        onClose,
      });

      page._triggerClose();

      expect(onClose).toHaveBeenCalledWith(id);
    });

    it('handles duplicate close events idempotently', async () => {
      const page = createMockPage();
      const onClose = vi.fn();
      const onRemoved = vi.fn();
      registry.onRemoved = onRemoved;
      await registry.register({
        page,
        browser: createMockBrowser(),
        context: createMockContext(),
        browserId: 'b1',
        onClose,
      });

      page._triggerClose();
      page._triggerClose();

      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onRemoved).toHaveBeenCalledTimes(1);
    });
  });

  describe('lifecycle races and bounded registration', () => {
    it('does not publish a page that closes while title() is pending', async () => {
      let resolveTitle: (value: string) => void = () => undefined;
      const closeHandlers = new Set<() => void>();
      const off = vi.fn((event: string, handler: () => void) => {
        if (event === 'close') closeHandlers.delete(handler);
      });
      const page = {
        url: () => 'https://closing.example',
        title: () => new Promise<string>((resolve) => (resolveTitle = resolve)),
        once: (event: string, handler: () => void) => {
          if (event === 'close') closeHandlers.add(handler);
        },
        off,
      } as unknown as Page;

      const onClose = vi.fn();
      const onRemoved = vi.fn();
      const release = vi.fn();
      registry.onRemoved = onRemoved;
      registry.reservePage = () => ({ release });

      const pending = registry.register({
        page,
        context: createMockContext(),
        browserId: 'b1',
        onClose,
      });

      // Trigger close before title() resolves
      for (const handler of Array.from(closeHandlers)) handler();
      resolveTitle('Late Title');

      const id = await pending;
      expect(registry.get(id)).toBeUndefined();
      expect(registry.list()).toHaveLength(0);
      expect(onClose).toHaveBeenCalledExactlyOnceWith(id);
      expect(onRemoved).not.toHaveBeenCalled();
      expect(off).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('cleans up listener and reservation when title() rejects', async () => {
      const closeHandlers = new Set<() => void>();
      const off = vi.fn((event: string, handler: () => void) => {
        if (event === 'close') closeHandlers.delete(handler);
      });
      const page = {
        url: () => 'https://broken.example',
        title: async () => {
          throw new Error('target closed');
        },
        once: (event: string, handler: () => void) => {
          if (event === 'close') closeHandlers.add(handler);
        },
        off,
      } as unknown as Page;

      const release = vi.fn();
      registry.reservePage = () => ({ release });

      await expect(
        registry.register({
          page,
          context: createMockContext(),
          browserId: 'b1',
        }),
      ).rejects.toThrow('target closed');

      expect(registry.list()).toHaveLength(0);
      expect(closeHandlers.size).toBe(0);
      expect(off).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('removes close listener on manual remove and ignores late close triggers', async () => {
      const closeHandlers: Array<() => void> = [];
      const removeListener = vi.fn((event: string, handler: () => void) => {
        if (event === 'close') {
          const idx = closeHandlers.indexOf(handler);
          if (idx !== -1) closeHandlers.splice(idx, 1);
        }
      });
      let capturedHandler: (() => void) | undefined;
      const page = {
        url: () => 'https://example.com',
        title: async () => 'Example',
        once: (event: string, handler: () => void) => {
          if (event === 'close') {
            capturedHandler = handler;
            closeHandlers.push(handler);
          }
        },
        removeListener,
      } as unknown as Page;

      const onClose = vi.fn();
      const onRemoved = vi.fn();
      const release = vi.fn();
      registry.onRemoved = onRemoved;
      registry.reservePage = () => ({ release });

      const id = await registry.register({
        page,
        context: createMockContext(),
        browserId: 'b1',
        onClose,
      });

      registry.remove(id);
      registry.remove(id); // idempotent

      // Even if a stale listener is invoked after removal, it is a no-op
      capturedHandler?.();

      expect(removeListener).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
      expect(onRemoved).toHaveBeenCalledTimes(1);
      expect(onClose).not.toHaveBeenCalled();
    });

    it('does not publish an already-closed page', async () => {
      const closeHandlers = new Set<() => void>();
      const off = vi.fn((event: string, handler: () => void) => {
        if (event === 'close') closeHandlers.delete(handler);
      });
      const title = vi.fn(async () => 'Never Read');
      const page = {
        url: () => 'https://closed.example',
        title,
        isClosed: () => true,
        once: (event: string, handler: () => void) => {
          if (event === 'close') closeHandlers.add(handler);
        },
        off,
      } as unknown as Page;

      const onClose = vi.fn();
      const release = vi.fn();
      registry.reservePage = () => ({ release });

      const id = await registry.register({
        page,
        context: createMockContext(),
        browserId: 'b1',
        onClose,
      });

      expect(registry.get(id)).toBeUndefined();
      expect(title).not.toHaveBeenCalled();
      expect(onClose).toHaveBeenCalledExactlyOnceWith(id);
      expect(off).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('ignores remove() calls with a mismatched generation', async () => {
      const onRemoved = vi.fn();
      registry.onRemoved = onRemoved;

      const id = await registry.register({
        page: createMockPage(),
        context: createMockContext(),
        browserId: 'b1',
      });

      registry.remove(id, 999);
      expect(registry.get(id)).toBeDefined();
      expect(onRemoved).not.toHaveBeenCalled();

      registry.remove(id, 1);
      expect(registry.get(id)).toBeUndefined();
      expect(onRemoved).toHaveBeenCalledTimes(1);
    });

    it('enforces bounded concurrent registration atomically through the injected reservation seam', async () => {
      let inUse = 0;
      const maxInUse = 2;
      const releasedIds: string[] = [];

      const boundedRegistry = new PageRegistry(undefined, {
        reservePage: (request) => {
          if (inUse >= maxInUse) {
            throw new Error(`page cap exceeded for ${request.id}`);
          }
          inUse += 1;
          return {
            release: () => {
              inUse -= 1;
              releasedIds.push(request.id);
            },
          };
        },
      });

      let releaseTitles: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (releaseTitles = resolve));
      const makeSlowPage = (label: string) =>
        ({
          url: () => `https://${label}.example`,
          title: async () => {
            await gate;
            return label;
          },
          once: vi.fn(),
          off: vi.fn(),
        }) as unknown as Page;

      const promises = [
        boundedRegistry.register({ page: makeSlowPage('one'), context: createMockContext(), browserId: 'b1' }),
        boundedRegistry.register({ page: makeSlowPage('two'), context: createMockContext(), browserId: 'b1' }),
        boundedRegistry.register({ page: makeSlowPage('three'), context: createMockContext(), browserId: 'b1' }),
      ];

      expect(inUse).toBe(2);

      releaseTitles();
      const results = await Promise.allSettled(promises);

      expect(results[0]?.status).toBe('fulfilled');
      expect(results[1]?.status).toBe('fulfilled');
      expect(results[2]?.status).toBe('rejected');

      expect(boundedRegistry.list()).toHaveLength(2);
      boundedRegistry.clear();
      expect(inUse).toBe(0);
      expect(releasedIds).toHaveLength(2);
    });

    it('applies reservation seam and idempotent removal to extension pages', () => {
      const broadcastPageCreated = vi.fn();
      const broadcastPageRemoved = vi.fn();
      const release = vi.fn();
      let allow = true;

      const extRegistry = new PageRegistry(
        {
          broadcastPageCreated,
          broadcastPageRemoved,
        } as unknown as import('../../src/services/WebSocketHub').WebSocketHub,
        {
          reservePage: () => {
            if (!allow) throw new Error('extension cap reached');
            return { release };
          },
        },
      );

      const id = extRegistry.registerExtensionPage('ext-browser', 7, 'https://ext.example');
      expect(broadcastPageCreated).toHaveBeenCalledTimes(1);

      allow = false;
      expect(() => extRegistry.registerExtensionPage('ext-browser', 8)).toThrow('extension cap reached');
      expect(broadcastPageCreated).toHaveBeenCalledTimes(1);

      extRegistry.remove(id);
      extRegistry.remove(id);
      expect(broadcastPageRemoved).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('ignores stale updateMetadata() completion after page removal', async () => {
      let resolveTitle: (value: string) => void = () => undefined;
      let calls = 0;
      const page = {
        url: () => 'https://updated.example',
        title: () => {
          calls += 1;
          if (calls === 1) return Promise.resolve('Initial Title');
          return new Promise<string>((resolve) => (resolveTitle = resolve));
        },
        once: vi.fn(),
        off: vi.fn(),
      } as unknown as Page;

      const id = await registry.register({
        page,
        context: createMockContext(),
        browserId: 'b1',
      });

      const entry = registry.get(id)!;
      const updating = registry.updateMetadata(id);
      registry.remove(id);
      resolveTitle('Stale Title');
      await updating;

      expect(entry.title).not.toBe('Stale Title');
      expect(registry.get(id)).toBeUndefined();
    });
  });
});
