import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { quickChatBounds } from '../../src/services/quickChatBounds';

const SIZE = { width: 400, height: 560 };

describe('quickChatBounds', () => {
  it('centres under a menu bar icon and stays inside the work area', () => {
    const workArea = { x: 0, y: 25, width: 1512, height: 957 };
    expect(quickChatBounds({ x: 956, y: 4, width: 34, height: 24 }, workArea, SIZE)).toEqual({
      x: 773,
      y: 32,
      ...SIZE,
    });
    // An icon near the right edge keeps the popup on screen.
    expect(quickChatBounds({ x: 1490, y: 4, width: 20, height: 24 }, workArea, SIZE).x).toBe(1112);
  });

  it('opens above a bottom taskbar icon, on a display left of the primary, and shrinks to a small screen', () => {
    const workArea = { x: -1920, y: 0, width: 1920, height: 1040 };
    expect(quickChatBounds({ x: -40, y: 1048, width: 24, height: 24 }, workArea, SIZE)).toEqual({
      x: -400,
      y: 480,
      ...SIZE,
    });
    expect(
      quickChatBounds({ x: 10, y: 0, width: 20, height: 20 }, { x: 0, y: 20, width: 320, height: 480 }, SIZE),
    ).toEqual({
      x: 0,
      y: 20,
      width: 320,
      height: 480,
    });
  });
});

describe('tray', () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock('electron');
  });

  async function trayFor(platform: NodeJS.Platform) {
    const created: (EventEmitter & Record<string, ReturnType<typeof vi.fn>>)[] = [];
    vi.doMock('electron', () => ({
      app: { quit: vi.fn() },
      Menu: { buildFromTemplate: (items: unknown[]) => ({ items }) },
      nativeImage: { createFromPath: () => ({ resize: () => ({ isEmpty: () => false }) }) },
      Tray: class extends EventEmitter {
        setToolTip = vi.fn();
        setContextMenu = vi.fn();
        popUpContextMenu = vi.fn();
        getBounds = vi.fn(() => ({ x: 0, y: 0, width: 0, height: 0 }));
        constructor() {
          super();
          created.push(this as never);
        }
      },
    }));
    const original = process.platform;
    Object.defineProperty(process, 'platform', { value: platform });
    try {
      const { createTray } = await import('../../src/adapters/tray');
      const onShow = vi.fn();
      const onQuickChat = vi.fn();
      createTray({ iconPath: 'icon.png', onShow, onQuickChat });
      return { tray: created[0]!, onShow, onQuickChat };
    } finally {
      Object.defineProperty(process, 'platform', { value: original });
    }
  }

  it('opens the quick chat on click and the menu on right click on macOS', async () => {
    const { tray, onQuickChat } = await trayFor('darwin');
    const bounds = { x: 956, y: 4, width: 34, height: 24 };
    tray.emit('click', {}, bounds);
    expect(onQuickChat).toHaveBeenCalledWith(bounds);
    expect(tray.setContextMenu).not.toHaveBeenCalled();
    tray.emit('right-click');
    const [menu] = tray.popUpContextMenu.mock.calls[0] as [{ items: { label: string }[] }];
    expect(menu.items.map((item) => item.label)).toEqual(['Show Po', 'Quit Po']);
  });

  it('keeps an attached menu with Quick chat on Linux', async () => {
    const { tray, onQuickChat } = await trayFor('linux');
    const [menu] = tray.setContextMenu.mock.calls[0] as [{ items: { label: string; click: () => void }[] }];
    expect(menu.items.map((item) => item.label)).toEqual(['Quick chat', 'Show Po', 'Quit Po']);
    menu.items[0]!.click();
    expect(onQuickChat).toHaveBeenCalledOnce();
  });
});

describe('quick chat window', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
    vi.doUnmock('electron');
  });

  async function openQuickChat(loadURL: (url: string) => Promise<void>) {
    vi.useFakeTimers();
    vi.doMock('electron', () => ({
      BrowserWindow: class extends EventEmitter {
        webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
        loadURL = vi.fn(loadURL);
        setVisibleOnAllWorkspaces = vi.fn();
        setBounds = vi.fn();
        show = vi.fn();
        hide = vi.fn();
        focus = vi.fn();
        isVisible = vi.fn(() => false);
        destroyed = false;
        isDestroyed = () => this.destroyed;
        destroy = () => {
          this.destroyed = true;
          this.emit('closed');
        };
      },
      nativeImage: {},
      screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 25, width: 1512, height: 957 } }) },
      shell: { openExternal: vi.fn() },
    }));
    const { destroyQuickChat, toggleQuickChat } = await import('../../src/adapters/quickChat');
    const onNotice = vi.fn();
    const onOpenInPo = vi.fn();
    const window = toggleQuickChat(
      { x: 956, y: 4, width: 34, height: 24 },
      { hubUrl: 'http://127.0.0.1:4321', preloadPath: 'preload.cjs', onOpenInPo, onNotice },
    );
    return { window, onNotice, onOpenInPo, destroyQuickChat };
  }

  it('opens only Home and session links in the full window, with their exact URL', async () => {
    const { window, onOpenInPo } = await openQuickChat(async () => {});
    const hub = 'http://127.0.0.1:4321';
    const navigate = (url: string) => {
      const event = { preventDefault: vi.fn() };
      window.webContents.emit('will-navigate', event, url);
      return event.preventDefault.mock.calls.length > 0;
    };
    const opened = [
      '/',
      '/?from=quick#top',
      '/session/s1',
      '/session/s1/tools?x=1#end',
      '/session/11111111-1111-4111-8111-111111111111%2Fs1/file%3Aa',
      '/session/%E0%A4%A',
    ].map((path) => hub + path);
    for (const url of opened) expect(navigate(url), url).toBe(true);
    expect(onOpenInPo.mock.calls).toEqual(opened.map((url) => [url]));
    expect(window.hide).toHaveBeenCalledTimes(opened.length);

    onOpenInPo.mockClear();
    for (const path of ['/settings', '/sessions/s1', '/session', '/page/calendar', '/pair', '/quick/x'])
      expect(navigate(hub + path), path).toBe(true);
    expect(navigate(hub + '/quick?draft=1')).toBe(false);
    // Another origin is refused by the shared navigation guard and never reaches the full window.
    expect(navigate('https://evil.example/session/s1')).toBe(true);
    expect(onOpenInPo).not.toHaveBeenCalled();
  });

  it('retries a failed load and stops once it succeeds', async () => {
    const loadURL = vi.fn(async () => {}).mockRejectedValueOnce(new Error('ERR_CONNECTION_REFUSED'));
    const { window, onNotice } = await openQuickChat(loadURL);
    await vi.runAllTimersAsync();

    expect(window.loadURL).toHaveBeenCalledTimes(2);
    expect(window.loadURL).toHaveBeenLastCalledWith('http://127.0.0.1:4321/quick');
    expect(onNotice.mock.calls).toEqual([[expect.stringContaining('Quick chat load failed (ERR_CONNECTION_REFUSED)')]]);
  });

  it('gives up after the bounded retries', async () => {
    const { window, onNotice } = await openQuickChat(async () => {
      throw new Error('ERR_CONNECTION_REFUSED');
    });
    await vi.runAllTimersAsync();

    expect(window.loadURL).toHaveBeenCalledTimes(4);
    expect(onNotice).toHaveBeenLastCalledWith('Quick chat failed to load: ERR_CONNECTION_REFUSED');
  });

  it('cancels a pending retry when the window closes', async () => {
    const { window, destroyQuickChat } = await openQuickChat(async () => {
      throw new Error('ERR_CONNECTION_REFUSED');
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    destroyQuickChat();

    expect(vi.getTimerCount()).toBe(0);
    await vi.runAllTimersAsync();
    expect(window.loadURL).toHaveBeenCalledOnce();
  });
});
