import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { executeToolRequest } from '../../src/extension/tools/handlers/index.js';
import { newPageHandler } from '../../src/extension/tools/handlers/tabs.js';

let originalChrome: typeof globalThis.chrome | undefined;

describe('tabs handler', () => {
  beforeEach(() => {
    originalChrome = globalThis.chrome;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalChrome) {
      (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = originalChrome;
    } else {
      delete (globalThis as Partial<typeof globalThis> & { chrome?: typeof globalThis.chrome }).chrome;
    }
  });

  it.each([undefined, { tabId: -1 }])('never substitutes an active tab for a stale page %j', async (entry) => {
    const getActive = vi.fn().mockReturnValue({ tabId: 22 });
    const result = await executeToolRequest(
      { id: '1', type: 'request', tool: 'browser_reload', arguments: {}, pageId: 'missing' },
      { tabRegistry: { get: () => entry, getActive } } as never,
    );
    expect(result.isError).toBe(true);
    expect(getActive).not.toHaveBeenCalled();
  });

  it('waits for created tab metadata before returning the new page payload', async () => {
    const registerMock = vi.fn().mockResolvedValue('page-2');
    const updateMetadataMock = vi.fn().mockResolvedValue(undefined);

    const tabsGetMock = vi
      .fn()
      .mockResolvedValueOnce({
        id: 101,
        url: '',
        title: '',
        status: 'loading',
        active: true,
        windowId: 7,
      })
      .mockResolvedValueOnce({
        id: 101,
        url: 'https://example.net/?tab=2',
        title: 'Example Domain',
        status: 'complete',
        active: true,
        windowId: 7,
      });

    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      tabs: {
        create: vi.fn().mockResolvedValue({
          id: 101,
          url: '',
          title: '',
          active: true,
          windowId: 7,
        }),
        get: tabsGetMock,
      },
    } as unknown as typeof globalThis.chrome;

    const result = await newPageHandler({ url: 'https://example.net/?tab=2', setAsCurrent: true }, {
      tabRegistry: {
        register: registerMock,
        updateMetadata: updateMetadataMock,
        setActive: vi.fn(),
      },
    } as never);

    expect(result.isError).toBeUndefined();
    expect(registerMock).toHaveBeenCalledWith(101);
    expect(updateMetadataMock).toHaveBeenCalledWith('page-2');
    expect(result.content).toEqual([
      {
        type: 'text',
        text: JSON.stringify({
          pageId: 'page-2',
          tabId: 101,
          url: 'https://example.net/?tab=2',
          title: 'Example Domain',
          isActive: true,
        }),
      },
    ]);
  });
});
