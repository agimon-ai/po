import type { BrowseRuntime } from '@agimon-ai/po-browse-tool';
import { vi, type Mock } from 'vitest';

interface FakePageEntry {
  readonly id: string;
  readonly ownerId?: string;
  readonly page?: { isClosed(): boolean; close(): Promise<void> };
}

export interface FakeBrowseRuntime {
  readonly runtime: BrowseRuntime;
  readonly fake: {
    pageRegistry: { findByOwner: Mock; get: Mock; remove: Mock };
    dispose: Mock;
  };
  readonly launch: Mock;
}

/** A browse runtime that launches nothing: enough for a mount to build the namespace and shut it down. */
export function fakeBrowseRuntime(): FakeBrowseRuntime {
  const launch = vi.fn();
  const fake = {
    tools: {
      browser_launch: {
        getDefinition: () => ({
          name: 'browser_launch',
          description: '',
          inputSchema: { type: 'object', properties: {} },
        }),
      },
      browser_download: {
        getDefinition: () => ({
          name: 'browser_download',
          description: '',
          inputSchema: {
            type: 'object',
            properties: { pageId: { type: 'string' }, uid: { type: 'string' } },
            required: ['pageId'],
          },
        }),
      },
    },
    pageRegistry: {
      findByOwner: vi.fn(() => [] as FakePageEntry[]),
      get: vi.fn(() => undefined),
      remove: vi.fn(),
      findByBrowser: vi.fn(() => []),
      touchPage: vi.fn(),
    },
    browserService: { launch, listBrowsers: () => [], closeBrowser: vi.fn() },
    stealthLauncher: { touch: vi.fn(), listBrowsers: () => [], close: vi.fn() },
    browserProcessRegistry: {
      findBrowserProcess: vi.fn(async () => undefined),
      releaseBrowserProcess: vi.fn(async () => undefined),
    },
    idleCleanup: { start: vi.fn(), stop: vi.fn() },
    webSocketHub: { stopLivenessSweep: vi.fn() },
    webServerManager: { stopServer: vi.fn(async () => undefined) },
    dispose: vi.fn(async () => undefined),
  };
  return { runtime: fake as unknown as BrowseRuntime, fake, launch };
}
