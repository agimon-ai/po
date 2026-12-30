import { afterEach, describe, expect, it, vi } from 'vitest';

import { executeToolRequest, type ToolContext } from '../../src/extension/tools/handlers';
import { cdpClick, cdpFill, cdpPressKey } from '../../src/extension/tools/handlers/cdp-input';
import { liveHandler, viewportControls } from '../../src/extension/tools/handlers/live';
import { navigateHandler } from '../../src/extension/tools/handlers/navigate';
import { startRecordingHandler } from '../../src/extension/tools/handlers/recording';
import type { LiveBrowseExecutionFence } from '../../src/utils/liveDispatch';
vi.mock('../../src/extension/utils/debuggerSession.js', () => ({
  acquireDebuggerSession: async () => async () => undefined,
}));
afterEach(() => vi.unstubAllGlobals());

describe('Live physical fence (synthetic commands only)', () => {
  const actions = [
    (f: LiveBrowseExecutionFence) => cdpClick(2, { x: 1, y: 1 }, f),
    (f: LiveBrowseExecutionFence) => cdpFill(2, 1, 1, 'x', f),
    (f: LiveBrowseExecutionFence) => cdpPressKey(2, 'Enter', [], f),
  ];
  it.each(actions)('stops on revocation, after marking dispatch, with uncertain outcome', async (action) => {
    let current = true;
    const fence = {
      check() {
        if (!current) throw new Error('stale');
      },
      markDispatchStarted: vi.fn(),
    };
    const sendCommand = vi.fn(async () => {
      current = false;
    });
    vi.stubGlobal('chrome', { debugger: { sendCommand } });
    await expect(action(fence)).rejects.toThrow('uncertain');
    expect(fence.markDispatchStarted).toHaveBeenCalledBefore(sendCommand);
    await expect(action(fence)).rejects.toThrow('stale');
    expect(sendCommand).toHaveBeenCalledTimes(1);
    expect(fence.markDispatchStarted).toHaveBeenCalledTimes(1);
  });
  it('does not navigate after revocation', async () => {
    const update = vi.fn();
    vi.stubGlobal('chrome', { tabs: { update } });
    const liveFence = {
      check() {
        throw new Error('revoked');
      },
      markDispatchStarted: vi.fn(),
    };
    expect((await navigateHandler({ url: 'about:blank' }, { liveFence } as unknown as ToolContext, 3)).isError).toBe(
      true,
    );
    expect(update).not.toHaveBeenCalled();
  });
});

describe('Live viewport', () => {
  it('excludes hidden, occluded, protected and off-screen controls without exporting values', async () => {
    const elements = Array.from({ length: 6 }, (_, i) => ({
      localName: 'button',
      value: 'private',
      textContent: 'private',
      closest: () => i === 1,
      checkVisibility: () => i !== 2,
      getBoundingClientRect: () => ({ left: i === 3 ? -1 : 1, top: 1, right: 11, bottom: 11, width: 10, height: 10 }),
      contains: () => i !== 4,
    }));
    vi.stubGlobal('window', { visualViewport: { scale: 1 } });
    vi.stubGlobal('document', {
      hasFocus: () => true,
      visibilityState: 'visible',
      querySelectorAll: () => elements,
      documentElement: { clientWidth: 99, clientHeight: 99 },
      elementFromPoint: () => null,
    });
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: (entries: unknown[]) => void) {
          queueMicrotask(() =>
            callback(
              elements.map((target, i) => ({
                target,
                isVisible: i !== 5,
                intersectionRatio: 1,
                boundingClientRect: target.getBoundingClientRect(),
              })),
            ),
          );
        }
        observe() {}
        disconnect() {}
      },
    );
    expect(await viewportControls()).toEqual([
      { tagName: 'button', role: 'button', field: { topRect: { x: 1, y: 1, width: 10, height: 10 } } },
    ]);
  });
  it('rejects background tabs, active recordings, and focus changes during a read', async () => {
    const pageId = 'page-3';
    const tab = { id: 1, active: false, windowId: 7, status: 'complete' };
    const win = { id: 7, type: 'normal', state: 'normal', focused: true, left: 0, top: 0, width: 500, height: 500 };
    const storage: Record<string, number> = { activeRecordingTabId: 1 };
    const executeScript = vi.fn(async () => {
      win.focused = false;
      return [{ frameId: 0, result: [] }];
    });
    vi.stubGlobal('chrome', {
      tabs: { get: async () => tab },
      windows: { get: async () => win },
      storage: { local: { get: async () => storage } },
      scripting: { executeScript },
    });
    const call = (read = true) =>
      executeToolRequest(
        {
          type: 'request',
          tool: 'browser_live_viewport',
          id: '1',
          pageId,
          arguments: { tabId: 1, read, liveRetention: 'ephemeral' },
        },
        { tabRegistry: { get: () => ({ tabId: 1 }) } } as unknown as ToolContext,
      );
    expect((await call()).isError).toBe(true);
    tab.active = true;
    expect((await call(false)).content[0]).toMatchObject({ text: expect.stringContaining('"recording":true') });
    expect((await call()).isError).toBe(true);
    expect(executeScript).not.toHaveBeenCalled();
    delete storage.activeRecordingTabId;
    expect((await call()).isError).toBe(true);
    expect(executeScript).toHaveBeenCalledOnce();
  });
});

it.each(['ephemeral', 'record'])(
  'excludes recording startup and %s inspection in either order',
  async (liveRetention) => {
    const context = { tabRegistry: { get: () => ({ tabId: 1 }) } } as unknown as ToolContext;
    const update = vi.fn(async () => {
      throw new Error('synthetic startup failure');
    });
    const executeScript = vi.fn(async () => [{ frameId: 0, result: [] }]);
    vi.stubGlobal('chrome', {
      tabs: { get: async () => ({ id: 1, active: true, windowId: 7, status: 'complete' }), update },
      windows: { get: async () => ({ id: 7, focused: true, type: 'normal', state: 'normal' }) },
      storage: { local: { get: async () => ({}) } },
      scripting: { executeScript },
    });
    const inspect = () => liveHandler({ pageId: 'p', tabId: 1, read: true, liveRetention }, context, 1);
    const start = () => startRecordingHandler({}, context, 1);
    const starting = start();
    await expect(inspect()).rejects.toThrow('live_browse_recording_active');
    expect((await starting).isError).toBe(true);
    expect(executeScript).not.toHaveBeenCalled();
    const reading = inspect();
    expect((await start()).isError).toBe(true);
    expect((await reading).isError).toBeFalsy();
    expect(update).toHaveBeenCalledOnce();
    expect(executeScript).toHaveBeenCalledOnce();
  },
);
