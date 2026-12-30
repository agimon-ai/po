import { EventEmitter } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: class extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler: vi.fn(),
      getURL: vi.fn(() => ''),
      forcefullyCrashRenderer: vi.fn(),
      executeJavaScript: vi.fn(async () => undefined),
      insertCSS: vi.fn(async (_css: string) => 'inset'),
      removeInsertedCSS: vi.fn(async (_key: string) => undefined),
    });
    isFullScreen = vi.fn(() => false);
    loadURL = vi.fn(async (_url: string) => undefined);
    hide = vi.fn();
    isMinimized = vi.fn(() => true);
    isDestroyed = vi.fn(() => false);
    isVisible = vi.fn(() => true);
    restore = vi.fn();
    show = vi.fn();
    focus = vi.fn();
  },
  dialog: { showMessageBox: vi.fn() },
  nativeImage: { createFromPath: () => ({ resize: () => ({ toDataURL: () => 'data:image/png;base64,AAAA' }) }) },
  shell: { openExternal: vi.fn() },
}));

const { BrowserWindow } = await import('electron');
const { cockpitWindows, createMainWindow, markQuitting, restoreCockpit, restoreOnActivation } =
  await import('../../src/adapters/mainWindow');
const { recoveryActionFromUrl, renderStartupHtml, startupPageDataUrl } = await import('../../src/services/startupPage');
const { DEGRADED_RETRYING_SCREEN, DEGRADED_SCREEN, startingScreen } =
  await import('../../src/services/startupRecovery');

const VALID_STARTUP_INPUT = {
  iconUrl: 'data:image/png;base64,AAAA',
  backdrop: {
    grain: 'data:image/webp;base64,BBBB',
    topLeft: 'data:image/webp;base64,CCCC',
    bottomLeft: 'data:image/webp;base64,DDDD',
    right: 'data:image/webp;base64,EEEE',
  },
  layout: {
    right: { aspectRatio: '869 / 992' },
    topLeft: { height: '53.226%', maxWidth: 'calc(100% - 87.601cqh)' },
    bottomLeft: { height: '46.774%', maxWidth: 'calc(100% - 76.310cqh)' },
  },
  colors: {
    deep: '#e7e0d1',
    bg: '#f2ece0',
    hi: '#18271f',
    text: '#2c3d34',
    dim: '#5a6d62',
    'border-soft': '#d6cdb8',
    green: '#1a6b4b',
    panel: '#fbf7ee',
    border: '#c4b99f',
    red: '#a8322a',
    orange: '#9a5a12',
    selected: '#1a6b4b',
    'on-selected': '#ffffff',
  },
};

describe('cockpit windows', () => {
  it('recovers hidden or minimized windows on activation without stealing focus', () => {
    expect(restoreOnActivation(false)).toBe(false);
    const cockpit = createMainWindow({ preloadPath: 'preload.cjs' });
    vi.mocked(cockpit.isMinimized).mockReturnValue(false);
    expect(restoreOnActivation(false)).toBe(false);
    vi.mocked(cockpit.isVisible).mockReturnValue(false);
    expect(restoreOnActivation(true)).toBe(false);
    expect(cockpit.show).not.toHaveBeenCalled();
    expect(restoreOnActivation(false)).toBe(true);
    expect(cockpit.restore).not.toHaveBeenCalled();
    vi.mocked(cockpit.isMinimized).mockReturnValue(true);
    expect(restoreOnActivation(false)).toBe(true);
    expect(cockpit.restore).toHaveBeenCalledOnce();
    expect(cockpit.focus).toHaveBeenCalledTimes(2);
    expect(cockpit.loadURL).not.toHaveBeenCalled();
    cockpit.emit('closed');
  });

  it('hides only the cockpit, restores it without navigation, and allows explicit Quit', () => {
    const cockpit = createMainWindow({
      preloadPath: 'preload.cjs',
      hubUrl: 'http://127.0.0.1:1',
    });
    new BrowserWindow(); // a hidden page-capture window
    const preventDefault = vi.fn();
    cockpit.emit('close', { preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(cockpit.hide).toHaveBeenCalledOnce();
    expect(cockpitWindows()).toEqual([cockpit]);

    expect(restoreCockpit()).toBe(true);
    expect(cockpit.restore).toHaveBeenCalledOnce();
    expect(cockpit.show).toHaveBeenCalledOnce();
    expect(cockpit.focus).toHaveBeenCalledOnce();
    expect(cockpit.loadURL).toHaveBeenCalledOnce();

    markQuitting();
    preventDefault.mockClear();
    cockpit.emit('close', { preventDefault });
    expect(preventDefault).not.toHaveBeenCalled();
    expect(restoreCockpit()).toBe(false);
    cockpit.emit('closed');
    expect(cockpitWindows()).toEqual([]);
  });

  it('reports only the first time the window is shown', () => {
    const onFirstShown = vi.fn();
    const cockpit = createMainWindow({
      preloadPath: 'preload.cjs',
      hubUrl: 'http://127.0.0.1:1',
      onFirstShown,
    });
    vi.mocked(cockpit.show).mockImplementation(() => void cockpit.emit('show'));
    expect(onFirstShown).not.toHaveBeenCalled();

    cockpit.emit('ready-to-show');
    expect(cockpit.show).toHaveBeenCalledOnce();
    expect(onFirstShown).toHaveBeenCalledOnce();

    cockpit.show();
    expect(onFirstShown).toHaveBeenCalledOnce();
    cockpit.emit('closed');
  });
});

describe.runIf(process.platform === 'darwin')('macOS window button inset', () => {
  it('reserves the inset only while the window buttons show', async () => {
    const cockpit = createMainWindow({ preloadPath: 'preload.cjs' });
    const { insertCSS, removeInsertedCSS } = cockpit.webContents;
    cockpit.webContents.emit('did-finish-load');
    expect(insertCSS).toHaveBeenCalledWith(expect.stringContaining('--po-window-inset-left: 80px'));

    cockpit.emit('enter-full-screen');
    await vi.waitFor(() => expect(removeInsertedCSS).toHaveBeenCalledWith('inset'));
    vi.mocked(cockpit.isFullScreen).mockReturnValue(true);
    cockpit.webContents.emit('did-finish-load');
    expect(insertCSS).toHaveBeenCalledOnce();

    cockpit.emit('leave-full-screen');
    expect(insertCSS).toHaveBeenCalledTimes(2);
    cockpit.emit('closed');
  });
});

describe('cockpit loadURL failure handling', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
  });

  async function loadFreshMainWindow() {
    vi.resetModules();
    return await import('../../src/adapters/mainWindow');
  }

  it('retries transient http loadURL failures with bounded backoff and recovers', async () => {
    vi.useFakeTimers();
    const { createMainWindow } = await loadFreshMainWindow();
    const onNotice = vi.fn();
    const cockpit = createMainWindow({
      preloadPath: 'preload.cjs',
      hubUrl: 'http://127.0.0.1:4321',
      onNotice,
    });
    vi.mocked(cockpit.loadURL)
      .mockReset()
      .mockRejectedValueOnce(new Error('ERR_CONNECTION_REFUSED'))
      .mockResolvedValueOnce(undefined);

    const { showCockpit } = await import('../../src/adapters/mainWindow');
    showCockpit(cockpit, 'http://127.0.0.1:4321', { onNotice });
    await vi.runAllTimersAsync();

    expect(cockpit.loadURL).toHaveBeenCalledTimes(2);
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('retrying in 250ms (attempt 1/3)'));
    expect(onNotice).not.toHaveBeenCalledWith(expect.stringContaining('Cockpit failed to load:'));
  });

  it('stops after bounded retries and reports final failure', async () => {
    vi.useFakeTimers();
    const { createMainWindow, showCockpit } = await loadFreshMainWindow();
    const onNotice = vi.fn();
    const cockpit = createMainWindow({
      preloadPath: 'preload.cjs',
      hubUrl: 'http://127.0.0.1:4321',
      onNotice,
    });
    vi.mocked(cockpit.loadURL)
      .mockReset()
      .mockRejectedValue(new Error('ERR_CONNECTION_REFUSED loading http://localhost/?token=private'));

    showCockpit(cockpit, 'http://127.0.0.1:4321', { onNotice });
    await vi.runAllTimersAsync();

    expect(cockpit.loadURL).toHaveBeenCalledTimes(4);
    expect(onNotice).toHaveBeenLastCalledWith('Cockpit failed to load: ERR_CONNECTION_REFUSED');
  });

  it('ignores ERR_ABORTED without retrying or reporting failure', async () => {
    vi.useFakeTimers();
    const { createMainWindow, showCockpit } = await loadFreshMainWindow();
    const onNotice = vi.fn();
    const cockpit = createMainWindow({
      preloadPath: 'preload.cjs',
      hubUrl: 'http://127.0.0.1:4321',
      onNotice,
    });
    vi.mocked(cockpit.loadURL)
      .mockReset()
      .mockRejectedValueOnce(Object.assign(new Error('aborted'), { code: 'ERR_ABORTED' }));

    showCockpit(cockpit, 'http://127.0.0.1:4321', { onNotice });
    await vi.runAllTimersAsync();

    expect(cockpit.loadURL).toHaveBeenCalledTimes(1);
    expect(onNotice).not.toHaveBeenCalled();
  });

  it('cancels pending retries when superseded by openCockpitAt', async () => {
    vi.useFakeTimers();
    const { createMainWindow, openCockpitAt, showCockpit } = await loadFreshMainWindow();
    const onNotice = vi.fn();
    const cockpit = createMainWindow({
      preloadPath: 'preload.cjs',
      hubUrl: 'http://127.0.0.1:4321',
      onNotice,
    });
    vi.mocked(cockpit.loadURL)
      .mockReset()
      .mockRejectedValueOnce(new Error('ERR_FAILED'))
      .mockResolvedValueOnce(undefined);

    showCockpit(cockpit, 'http://127.0.0.1:4321', { onNotice });
    await Promise.resolve();
    openCockpitAt('http://127.0.0.1:4321/session/1');
    await vi.runAllTimersAsync();

    expect(cockpit.loadURL).toHaveBeenCalledTimes(2);
    expect(cockpit.loadURL).toHaveBeenLastCalledWith('http://127.0.0.1:4321/session/1');
  });

  it('cancels pending retries when the window closes or app quits', async () => {
    vi.useFakeTimers();
    const { createMainWindow, markQuitting, showCockpit } = await loadFreshMainWindow();
    const cockpit = createMainWindow({
      preloadPath: 'preload.cjs',
      hubUrl: 'http://127.0.0.1:4321',
    });
    vi.mocked(cockpit.loadURL).mockReset().mockRejectedValue(new Error('ERR_FAILED'));

    showCockpit(cockpit, 'http://127.0.0.1:4321');
    await Promise.resolve();
    cockpit.emit('closed');
    await vi.runAllTimersAsync();
    expect(cockpit.loadURL).toHaveBeenCalledTimes(1);

    const cockpit2 = createMainWindow({
      preloadPath: 'preload.cjs',
      hubUrl: 'http://127.0.0.1:4322',
    });
    vi.mocked(cockpit2.loadURL).mockReset().mockRejectedValue(new Error('ERR_FAILED'));
    showCockpit(cockpit2, 'http://127.0.0.1:4322');
    await Promise.resolve();
    markQuitting();
    await vi.runAllTimersAsync();
    expect(cockpit2.loadURL).toHaveBeenCalledTimes(1);
  });

  it('handles synchronous loadURL throws without crashing', async () => {
    vi.useFakeTimers();
    const { createMainWindow, showCockpit } = await loadFreshMainWindow();
    const onNotice = vi.fn();
    const cockpit = createMainWindow({
      preloadPath: 'preload.cjs',
      hubUrl: 'http://127.0.0.1:4321',
      onNotice,
    });
    vi.mocked(cockpit.loadURL)
      .mockReset()
      .mockImplementationOnce(() => {
        throw new Error('sync load failure');
      });

    showCockpit(cockpit, 'http://127.0.0.1:4321', { onNotice });
    await vi.runAllTimersAsync();

    expect(cockpit.loadURL).toHaveBeenCalledTimes(2);
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('navigation error'));
  });
});

describe('window recovery', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
  });

  const HUB = 'http://127.0.0.1:4321';

  async function openWindow() {
    vi.useFakeTimers();
    vi.resetModules();
    const adapter = await import('../../src/adapters/mainWindow');
    const { dialog } = await import('electron');
    const prompt = vi.mocked(dialog.showMessageBox).mockReset();
    prompt.mockResolvedValue({ response: 0, checkboxChecked: false });
    const onNotice = vi.fn();
    const onRecoveryAction = vi.fn();
    const window = adapter.createMainWindow({ preloadPath: 'preload.cjs', hubUrl: HUB, onNotice, onRecoveryAction });
    const loadURL = vi.mocked(window.loadURL).mockClear();
    const at = (url: string) => vi.mocked(window.webContents.getURL).mockReturnValue(url);
    const die = (reason = 'crashed') => window.webContents.emit('render-process-gone', {}, { reason, exitCode: 5 });
    return { ...adapter, window, loadURL, prompt, onNotice, onRecoveryAction, at, die };
  }

  it('restores the current route in a new renderer', async () => {
    const { window, loadURL, prompt, at, die } = await openWindow();
    at(HUB + '/session/s1/files');
    die('killed');
    expect(loadURL).not.toHaveBeenCalled();
    await vi.runAllTimersAsync();
    expect(loadURL.mock.calls).toEqual([[HUB + '/session/s1/files']]);
    expect(prompt).not.toHaveBeenCalled();
    window.emit('closed');
  });

  it('loads the cockpit when the renderer died before showing it', async () => {
    const { loadURL, at, die } = await openWindow();
    at('data:text/html,starting');
    die('oom');
    await vi.runAllTimersAsync();
    expect(loadURL.mock.calls).toEqual([[HUB]]);
  });

  it('leaves the page alone after a clean exit, a close or Quit', async () => {
    const { window, loadURL, at, die, markQuitting } = await openWindow();
    at(HUB);
    die('clean-exit');
    die();
    window.emit('closed');
    await vi.runAllTimersAsync();
    markQuitting();
    die();
    await vi.runAllTimersAsync();
    expect(loadURL).not.toHaveBeenCalled();
  });

  it('stops after repeated crashes, asks once, and starts over when the window is opened again', async () => {
    const { window, loadURL, prompt, onNotice, at, die, restoreCockpit } = await openWindow();
    at(HUB + '/session/s1');
    for (let crash = 0; crash < 6; crash += 1) {
      die();
      await vi.advanceTimersByTimeAsync(15_000);
    }
    expect(loadURL).toHaveBeenCalledTimes(5);
    expect(onNotice).toHaveBeenLastCalledWith(expect.stringContaining('not restarting it again'));
    expect(prompt).toHaveBeenCalledOnce();

    expect(restoreCockpit()).toBe(true);
    expect(loadURL).toHaveBeenCalledTimes(6);
    die();
    await vi.advanceTimersByTimeAsync(250);
    expect(loadURL).toHaveBeenCalledTimes(7);
    window.emit('closed');
  });

  it('asks before replacing a window that stops responding', async () => {
    const { window, prompt, at } = await openWindow();
    at(HUB);
    const end = vi.mocked(window.webContents.forcefullyCrashRenderer);
    window.emit('unresponsive');
    window.emit('unresponsive');
    expect(prompt).toHaveBeenCalledOnce();
    expect(prompt.mock.calls[0]![1 as 0]).toMatchObject({ buttons: ['Wait', 'Reload'], defaultId: 0, cancelId: 0 });
    await vi.runAllTimersAsync();
    expect(end).not.toHaveBeenCalled();

    prompt.mockResolvedValue({ response: 1, checkboxChecked: false });
    window.emit('unresponsive');
    await vi.runAllTimersAsync();
    expect(end).toHaveBeenCalledOnce();
  });

  it('withdraws the question when the window answers again', async () => {
    const { window, prompt } = await openWindow();
    window.emit('unresponsive');
    const { signal } = prompt.mock.calls[0]![1 as 0] as unknown as { signal: AbortSignal };
    window.emit('responsive');
    expect(signal.aborted).toBe(true);
  });

  it('runs a recovery action only from its own startup page', async () => {
    const { window, onRecoveryAction, at } = await openWindow();
    const event = { preventDefault: vi.fn() };
    at(HUB);
    window.webContents.emit('will-navigate', event, 'po-recovery:safe-mode?');
    expect(event.preventDefault).toHaveBeenCalled();
    expect(onRecoveryAction).not.toHaveBeenCalled();
    at('data:text/html,failed');
    window.webContents.emit('will-navigate', event, 'po-recovery:safe-mode?');
    expect(onRecoveryAction).toHaveBeenCalledExactlyOnceWith('safe-mode');
  });

  it('confines the window to the latest hub after another one starts on a new port', async () => {
    const { window, showCockpit } = await openWindow();
    showCockpit(window, 'http://127.0.0.1:5000');
    const blocked = (url: string) => {
      const event = { preventDefault: vi.fn() };
      window.webContents.emit('will-navigate', event, url);
      return event.preventDefault.mock.calls.length > 0;
    };
    expect(blocked('http://127.0.0.1:5000/session/s1')).toBe(false);
    expect(blocked(HUB)).toBe(true);
  });

  it('raises the online event after a wake, in web pages only', async () => {
    const { window, reconnectPage, onNotice, at } = await openWindow();
    const run = vi.mocked(window.webContents.executeJavaScript);
    at('data:text/html,starting');
    reconnectPage(window, onNotice);
    expect(run).not.toHaveBeenCalled();
    at(HUB);
    reconnectPage(window, onNotice);
    expect(run).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("new Event('online')"));
  });
});

describe('startupPage', () => {
  it('renders a script-free Bamboo Day splash with strict CSP, semantic tokens, and accurate copy', () => {
    const html = renderStartupHtml(VALID_STARTUP_INPUT, startingScreen(0));
    expect(html).toContain(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`,
    );
    expect(html).not.toContain('<script');
    expect(html).toContain('--po-deep:#e7e0d1');
    expect(html).toContain('aria-hidden="true" data-testid="bamboo-backdrop"');
    expect(html).toContain('data-bamboo-layer="grain" src="data:image/webp;base64,BBBB"');
    expect(html).toContain('data-bamboo-layer="right" src="data:image/webp;base64,EEEE"');
    expect(html).toContain('<h1>Starting Po</h1>');
    expect(html).toContain('<p>Opening your local cockpit.</p>');
    expect(html).not.toContain('several minutes');
    expect(html).toContain('@media (prefers-reduced-motion: reduce)');
    expect(startupPageDataUrl(VALID_STARTUP_INPUT, startingScreen(0))).toMatch(/^data:text\/html;charset=UTF-8,/u);
  });

  it('offers its actions as buttons the main process can recognise, without scripts', () => {
    const html = renderStartupHtml(VALID_STARTUP_INPUT, DEGRADED_SCREEN);
    expect(html).not.toContain('<script');
    expect(html).toContain('<p role="alert">');
    const targets = [...html.matchAll(/formaction="([^"]+)"/gu)].map((match) => match[1]!);
    expect(targets.map(recoveryActionFromUrl)).toEqual(['retry', 'open-log', 'safe-mode']);
    // Chromium adds an empty query when it submits the form.
    expect(recoveryActionFromUrl('po-recovery:retry?')).toBe('retry');
    for (const url of ['po-recovery:quit', 'po-recovery:', 'https://example.com/?po-recovery:retry', 'data:,retry'])
      expect(recoveryActionFromUrl(url)).toBeUndefined();

    const retrying = renderStartupHtml(VALID_STARTUP_INPUT, DEGRADED_RETRYING_SCREEN);
    expect(retrying).toMatch(/class="primary" disabled aria-busy="true"/u);
    expect(retrying).toMatch(/formaction="po-recovery:safe-mode" disabled/u);
  });

  it('marks finished, current and waiting steps in words', () => {
    const html = renderStartupHtml(VALID_STARTUP_INPUT, startingScreen(1));
    expect(html).toContain('Start the local server<span class="sr-only">: Done</span>');
    expect(html).toContain('<li class="current" aria-current="step">');
    expect(html).toContain('Open the cockpit<span class="sr-only">: Waiting</span>');
  });

  it('rejects malformed palette, icon, backdrop, or layout values', () => {
    expect(() =>
      renderStartupHtml({ ...VALID_STARTUP_INPUT, iconUrl: 'https://example.com/icon.png' }, startingScreen(0)),
    ).toThrow(/startup icon/u);
    expect(() =>
      renderStartupHtml(
        {
          ...VALID_STARTUP_INPUT,
          backdrop: { ...VALID_STARTUP_INPUT.backdrop, grain: 'data:image/jpeg;base64,AAAA' },
        },
        startingScreen(0),
      ),
    ).toThrow(/backdrop layer: grain/u);
    expect(() =>
      renderStartupHtml(
        {
          ...VALID_STARTUP_INPUT,
          layout: { ...VALID_STARTUP_INPUT.layout, right: { aspectRatio: '1; background:url(x)' } },
        },
        startingScreen(0),
      ),
    ).toThrow(/backdrop layout: right\.aspectRatio/u);
    expect(() =>
      renderStartupHtml(
        {
          ...VALID_STARTUP_INPUT,
          colors: { ...VALID_STARTUP_INPUT.colors, deep: 'red' },
        },
        startingScreen(0),
      ),
    ).toThrow(/palette role: deep/u);
  });
});
