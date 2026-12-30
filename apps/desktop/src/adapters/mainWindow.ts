import path from 'node:path';

import { nextRestart } from '@agimon-ai/po-host-node/restartPolicy';
import { BrowserWindow, dialog, nativeImage, shell } from 'electron';

import {
  recoveryActionFromUrl,
  startupPageDataUrl,
  type BambooBackdropImages,
  type BambooBackdropLayout,
  type RecoveryAction,
  type StartupScreen,
} from '../services/startupPage';

const MIN_WIDTH = 900;
const MIN_HEIGHT = 600;
const DEFAULT_WIDTH = 1440;
const DEFAULT_HEIGHT = 900;
const EXTERNAL_PROTOCOLS = new Set(['https:']);
/** Centred in the cockpit's top bars, which share their row with the window buttons. */
const MACOS_WINDOW_BUTTONS = { x: 14, y: 20 } as const;
/**
 * Only the corner under the macOS window buttons is reserved. Headers in that corner start after the left inset;
 * a surface without a header stays below the top inset. A header marked data-po-window-drag moves the window,
 * except on its controls, and on popups drawn over it.
 */
const MACOS_TITLEBAR_CSS = `
  :root { --po-window-inset-top: 40px; --po-window-inset-left: 80px; }
  [data-po-window-drag], [data-testid="cloud-page"] > header { -webkit-app-region: drag; user-select: none; }
  :is([data-po-window-drag], [data-testid="cloud-page"] > header) :is(a, button, input, select, textarea, [role="button"], [role="combobox"], [tabindex]:not([tabindex="-1"])),
  :is([role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]) {
    -webkit-app-region: no-drag;
  }
  [data-testid="cloud-page"] > header { padding-left: 5.5rem !important; }
`;
const LOAD_RETRY_DELAYS_MS = [250, 750, 1500] as const;

type LoadRecoveryState = {
  generation: number;
  timer?: ReturnType<typeof setTimeout>;
  onNotice?: (message: string) => void;
  /** The last page asked for, to restore when the renderer dies before showing it. */
  url?: string;
  /** Recent renderer crashes, for the restart policy. */
  crashes: number[];
  /** Automatic renderer restarts ended; the next deliberate load starts over. */
  gaveUp: boolean;
};

const cockpits = new Set<BrowserWindow>();
const loadStates = new Map<BrowserWindow, LoadRecoveryState>();
let quitting = false;

function clearLoadTimer(state: LoadRecoveryState): void {
  if (state.timer !== undefined) {
    clearTimeout(state.timer);
    state.timer = undefined;
  }
}

function getLoadState(window: BrowserWindow): LoadRecoveryState {
  let state = loadStates.get(window);
  if (state === undefined) {
    const created: LoadRecoveryState = { generation: 0, crashes: [], gaveUp: false };
    state = created;
    loadStates.set(window, created);
    window.once('closed', () => {
      created.generation += 1;
      clearLoadTimer(created);
      loadStates.delete(window);
    });
  }
  return state;
}

function isAbortedLoadError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { code?: unknown; errno?: unknown };
  return candidate.code === 'ERR_ABORTED' || candidate.errno === -3;
}

/** Loads a page, retrying a failed HTTP load a few times until a newer load, the window closing or Quit cancels it. */
export function loadWindowUrl(
  window: BrowserWindow,
  url: string,
  options: { retry: boolean; label?: string; onNotice?: (message: string) => void },
): void {
  const label = options.label ?? 'Cockpit';
  const state = getLoadState(window);
  if (options.onNotice !== undefined) state.onNotice = options.onNotice;
  state.url = url;
  state.gaveUp = false;
  state.generation += 1;
  clearLoadTimer(state);
  const generation = state.generation;
  const canRetry = options.retry && /^https?:\/\//u.test(url);

  const handleFailure = (error: unknown, attempt: number): void => {
    if (quitting || window.isDestroyed() || state.generation !== generation || isAbortedLoadError(error)) return;
    // Electron can include the full URL and its credentials in a load error.
    const message = (error instanceof Error && /^ERR_[A-Z_0-9]+/u.exec(error.message)?.[0]) || 'navigation error';
    const delay = LOAD_RETRY_DELAYS_MS[attempt];
    if (canRetry && delay !== undefined) {
      state.onNotice?.(
        `${label} load failed (${message}); retrying in ${delay}ms (attempt ${attempt + 1}/${LOAD_RETRY_DELAYS_MS.length}).`,
      );
      state.timer = setTimeout(() => {
        state.timer = undefined;
        attemptLoad(attempt + 1);
      }, delay);
      state.timer.unref?.();
      return;
    }
    state.onNotice?.(`${label} failed to load: ${message}`);
  };

  const attemptLoad = (attempt: number): void => {
    if (quitting || window.isDestroyed() || state.generation !== generation) return;
    let loadPromise: Promise<void>;
    try {
      loadPromise = window.loadURL(url);
    } catch (error) {
      handleFailure(error, attempt);
      return;
    }
    loadPromise.then(
      () => {
        if (state.generation === generation) clearLoadTimer(state);
      },
      (error: unknown) => {
        handleFailure(error, attempt);
      },
    );
  };

  attemptLoad(0);
}

/** Loads the page a dead renderer was showing, in a fresh renderer. The hub keeps running throughout. */
function restorePage(window: BrowserWindow, state: LoadRecoveryState, label: string): void {
  if (quitting || window.isDestroyed()) return;
  // The committed address follows in-page navigation. A renderer lost on the startup page has the page it was loading.
  const current = window.webContents.getURL();
  const url = /^https?:/u.test(current) ? current : state.url;
  if (url !== undefined) loadWindowUrl(window, url, { retry: true, label, onNotice: state.onNotice });
}

/**
 * Replaces a renderer that exits, within the hub's restart policy. The window keeps its place, its bridge and
 * its current route.
 */
export function superviseRenderer(
  window: BrowserWindow,
  options: { label: string; onNotice?: (message: string) => void; onGaveUp: () => void },
): void {
  const state = getLoadState(window);
  window.webContents.on('render-process-gone', (_event, { reason }) => {
    if (quitting || window.isDestroyed() || reason === 'clean-exit') return;
    // Ends a load still waiting on the dead renderer.
    state.generation += 1;
    clearLoadTimer(state);
    const restart = nextRestart(null, state.crashes, Date.now());
    if (restart === undefined) {
      state.gaveUp = true;
      options.onNotice?.(`${options.label} renderer keeps failing (${reason}); not restarting it again`);
      options.onGaveUp();
      return;
    }
    state.crashes = restart.crashes;
    options.onNotice?.(`${options.label} renderer exited (${reason}); restarting it`);
    state.timer = setTimeout(() => {
      state.timer = undefined;
      restorePage(window, state, options.label);
    }, restart.delayMs);
  });
}

/** A reload the person asked for, so it starts a new crash budget. */
function reloadRenderer(window: BrowserWindow): void {
  if (quitting || window.isDestroyed()) return;
  const state = getLoadState(window);
  state.crashes = [];
  if (state.gaveUp) restorePage(window, state, 'Cockpit');
  // A hung renderer ignores a reload. Ending it makes its supervisor restore the route.
  else window.webContents.forcefullyCrashRenderer();
}

/** Returns a function that asks whether to wait for the window or reload it, one question at a time. */
function reloadPrompt(window: BrowserWindow): () => void {
  let open: AbortController | undefined;
  window.on('responsive', () => open?.abort());
  return () => {
    // A hidden window reloads when it is next shown.
    if (open !== undefined || quitting || window.isDestroyed() || !window.isVisible()) return;
    const prompt = (open = new AbortController());
    void dialog
      .showMessageBox(window, {
        type: 'warning',
        message: 'Po is not responding',
        detail:
          'Your sessions keep running. You can wait, or reload the window. Reloading can lose text you have not sent.',
        buttons: ['Wait', 'Reload'],
        defaultId: 0,
        cancelId: 0,
        signal: prompt.signal,
      })
      .then(
        ({ response }) => response === 1 && !prompt.signal.aborted,
        () => false,
      )
      .then((reload) => {
        open = undefined;
        if (reload) reloadRenderer(window);
      });
  };
}

/**
 * Makes an open page reconnect now instead of at its next backoff. The web client already does that when its
 * browser reports the network is back, so this raises the same event and adds no bridge.
 */
export function reconnectPage(window: BrowserWindow, onNotice: (message: string) => void): void {
  if (window.isDestroyed() || !/^https?:/u.test(window.webContents.getURL())) return;
  void window.webContents
    .executeJavaScript("window.dispatchEvent(new Event('online')); undefined")
    .catch((error: unknown) => onNotice(`Reconnect after wake failed: ${String(error)}`));
}

/** The live cockpits, including hidden ones but not page-capture windows. */
export function cockpitWindows(): BrowserWindow[] {
  return [...cockpits];
}

export function markQuitting(): void {
  quitting = true;
  for (const state of loadStates.values()) {
    state.generation += 1;
    clearLoadTimer(state);
  }
}

/** macOS can activate an app without sending a reopen event. */
export function restoreOnActivation(quickChatVisible: boolean): boolean {
  if (quickChatVisible || cockpitWindows().some((window) => window.isVisible() && !window.isMinimized())) return false;
  return restoreCockpit();
}

/** Brings back the same cockpit without navigating or losing its state, unless its renderer had given up. */
export function restoreCockpit(): boolean {
  const [window] = cockpitWindows();
  if (quitting || window === undefined) return false;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  if (loadStates.get(window)?.gaveUp === true) reloadRenderer(window);
  return true;
}

/** Shows the cockpit on a page of its own origin, such as a session the quick chat hands over. */
export function openCockpitAt(url: string): boolean {
  const [window] = cockpitWindows();
  if (quitting || window === undefined) return false;
  // ponytail: a full load of the route. A bridge call to navigate in place avoids the reload if it feels slow.
  if (window.webContents.getURL() !== url) loadWindowUrl(window, url, { retry: true });
  return restoreCockpit();
}

/** The bundled images and colors every startup screen is drawn with. */
export interface StartupAssets {
  iconPath: string;
  backdrop: BambooBackdropImages;
  layout: BambooBackdropLayout;
  colors: unknown;
}

/** Shows Po's own startup page, in place of the cockpit when there was one. */
export function showStartupScreen(
  window: BrowserWindow,
  { iconPath, ...assets }: StartupAssets,
  screen: StartupScreen,
  onNotice?: (message: string) => void,
): void {
  if (quitting || window.isDestroyed()) return;
  const iconUrl = nativeImage.createFromPath(path.resolve(iconPath)).resize({ width: 72, height: 72 }).toDataURL();
  loadWindowUrl(window, startupPageDataUrl({ iconUrl, ...assets }, screen), { retry: false, onNotice });
}

const confinedOrigins = new WeakMap<BrowserWindow, string>();

/**
 * Confines the window to the cockpit it was opened for.
 *
 * The renderer loads a network origin, so it is treated as one. Anything that
 * is not this cockpit either opens in the user's real browser, where it gets
 * the browser's own protections, or does not open at all.
 */
export function confineNavigation(window: BrowserWindow, hubUrl: string): void {
  // A hub started again can have another port, so the handlers read the origin of the latest one.
  const confined = confinedOrigins.has(window);
  confinedOrigins.set(window, new URL(hubUrl).origin);
  if (confined) return;

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (EXTERNAL_PROTOCOLS.has(new URL(url).protocol)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  window.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin === confinedOrigins.get(window)) return;
    event.preventDefault();
    if (EXTERNAL_PROTOCOLS.has(new URL(url).protocol)) void shell.openExternal(url);
  });

  // A renderer that somehow attaches a webview would otherwise inherit this
  // window's preload and its bridge.
  window.webContents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
}

/** Opens a window, loading an already-serving cockpit when given one. It shows once its first page is ready. */
export function createMainWindow(input: {
  preloadPath: string;
  hubUrl?: string;
  /** A button on the startup page was pressed. */
  onRecoveryAction?: (action: RecoveryAction) => void;
  onNotice?: (message: string) => void;
  onFirstShown?: () => void;
}): BrowserWindow {
  const window = new BrowserWindow({
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    show: false,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    ...(process.platform === 'darwin' ? { trafficLightPosition: MACOS_WINDOW_BUTTONS } : {}),
    webPreferences: {
      preload: path.resolve(input.preloadPath),
      // The cockpit bootstraps through a service worker. An in-memory partition
      // gives each desktop launch the bundle shipped by that app version instead
      // of reviving a worker cached by an older installation.
      partition: 'po-desktop',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
    },
  });

  if (process.platform === 'darwin') {
    let inserted: Promise<string> | undefined;
    const insert = (): void => {
      inserted = window.webContents.insertCSS(MACOS_TITLEBAR_CSS);
    };
    window.webContents.on('did-finish-load', () => {
      if (!window.isFullScreen()) insert();
    });
    // Full screen has no window buttons, so the page gets the whole height back.
    window.on('enter-full-screen', () => {
      void inserted?.then((key) => window.webContents.removeInsertedCSS(key));
      inserted = undefined;
    });
    window.on('leave-full-screen', insert);
  }
  window.webContents.on('will-navigate', (event, url) => {
    const action = recoveryActionFromUrl(url);
    if (action === undefined) return;
    event.preventDefault();
    // Only Po's own startup page is a data: page here, so the cockpit cannot ask for these.
    if (window.webContents.getURL().startsWith('data:')) input.onRecoveryAction?.(action);
  });
  const askToReload = reloadPrompt(window);
  window.on('unresponsive', askToReload);
  superviseRenderer(window, { label: 'Cockpit', onNotice: input.onNotice, onGaveUp: askToReload });
  cockpits.add(window);
  window.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    window.hide();
  });
  window.once('closed', () => {
    cockpits.delete(window);
  });
  if (input.onFirstShown !== undefined) window.once('show', input.onFirstShown);
  window.once('ready-to-show', () => window.show());
  if (input.hubUrl !== undefined) showCockpit(window, input.hubUrl, { onNotice: input.onNotice });
  return window;
}

/** Replaces the startup scene with the serving cockpit. */
export function showCockpit(
  window: BrowserWindow,
  hubUrl: string,
  options?: { onNotice?: (message: string) => void },
): void {
  confineNavigation(window, hubUrl);
  loadWindowUrl(window, hubUrl, { retry: true, onNotice: options?.onNotice });
}
