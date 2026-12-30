import { afterEach, describe, expect, it, vi } from 'vitest';

import { TabRegistry } from '../../../src/extension/services/TabRegistry.js';

describe('TabRegistry persistence', () => {
  const originalChrome = globalThis.chrome;

  afterEach(() => {
    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = originalChrome;
  });

  it('restores page-to-tab mappings after a service worker restart', async () => {
    const store: Record<string, unknown> = {};
    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      tabs: { get: vi.fn(async () => ({ url: 'https://a.test/', title: 'A', active: true, windowId: 1 })) },
      storage: {
        session: {
          set: vi.fn(async (items: Record<string, unknown>) => Object.assign(store, items)),
          get: vi.fn(async (key: string) => ({ [key]: store[key] })),
        },
      },
    } as unknown as typeof globalThis.chrome;

    const before = new TabRegistry();
    before.registerPage('page-7', 'https://a.test/');
    before.mapPageToTab('page-7', 42);

    const restarted = new TabRegistry();
    await restarted.restore();

    expect(restarted.get('page-7')?.tabId).toBe(42);
    expect(restarted.getByTabId(42)?.id).toBe('page-7');
  });
});
