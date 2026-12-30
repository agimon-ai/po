import path from 'node:path';

import { destinationKindFromWebPath, destinationToWebPath } from '@agimon-ai/po-contract/destination';
import { BrowserWindow, type Rectangle, screen } from 'electron';

import { quickChatBounds } from '../services/quickChatBounds';
import { confineNavigation, loadWindowUrl, superviseRenderer } from './mainWindow';

const SIZE = { width: 400, height: 560 };
const QUICK_CHAT_PATH = destinationToWebPath({ kind: 'quickChat' });
/** A click on the icon blurs the open popup first; a toggle this soon after means "close", not "reopen". */
const BLUR_TOGGLE_MS = 300;

let quick: BrowserWindow | undefined;
let hiddenByBlurAt = 0;

export function quickChatWindow(): BrowserWindow | undefined {
  return quick !== undefined && !quick.isDestroyed() ? quick : undefined;
}

interface QuickChatInput {
  hubUrl: string;
  preloadPath: string;
  onOpenInPo: (url: string) => void;
  onNotice?: (message: string) => void;
}

function createQuickChat(input: QuickChatInput) {
  const window = new BrowserWindow({
    ...SIZE,
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    hiddenInMissionControl: true,
    webPreferences: {
      preload: path.resolve(input.preloadPath),
      partition: 'po-desktop',
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
    },
  });
  // Without skipTransformProcessType, macOS briefly turns Po into a background app, which hides the cockpit.
  window.setVisibleOnAllWorkspaces(true, { skipTransformProcessType: true });
  const hubOrigin = new URL(input.hubUrl).origin;
  confineNavigation(window, input.hubUrl);
  // Links inside the quick chat open the full window instead: a session's Open in Po, or Home.
  window.webContents.on('will-navigate', (event, url) => {
    const target = new URL(url);
    if (target.origin !== hubOrigin || target.pathname === QUICK_CHAT_PATH) return;
    event.preventDefault();
    const kind = destinationKindFromWebPath(target.pathname);
    if (kind === 'home' || kind === 'session') {
      window.hide();
      input.onOpenInPo(target.href);
    }
  });
  window.webContents.on('before-input-event', (_event, key) => {
    if (key.type === 'keyDown' && key.key === 'Escape') window.hide();
  });
  window.on('blur', () => {
    if (!window.isVisible()) return;
    hiddenByBlurAt = Date.now();
    window.hide();
  });
  window.on('close', (event) => {
    event.preventDefault();
    window.hide();
  });
  // Once it gives up, the next click on the icon makes a new window.
  superviseRenderer(window, { label: 'Quick chat', onNotice: input.onNotice, onGaveUp: () => window.destroy() });
  loadWindowUrl(window, new URL(QUICK_CHAT_PATH, input.hubUrl).href, {
    retry: true,
    label: 'Quick chat',
    onNotice: input.onNotice,
  });
  return window;
}

/**
 * Opens the quick chat under the menu bar icon, or closes it when it is open. The window is made once and kept,
 * so the selected session and an unsent message survive closing it.
 */
export function toggleQuickChat(icon: Rectangle, input: QuickChatInput): BrowserWindow {
  const existing = quickChatWindow();
  if (existing?.isVisible()) {
    existing.hide();
    return existing;
  }
  if (existing !== undefined && Date.now() - hiddenByBlurAt < BLUR_TOGGLE_MS) return existing;
  const window = existing ?? createQuickChat(input);
  quick = window;
  // Linux reports no tray bounds, so the popup opens at the pointer there.
  const anchor = icon.width > 0 ? icon : { ...screen.getCursorScreenPoint(), width: 0, height: 0 };
  window.setBounds(quickChatBounds(anchor, screen.getDisplayMatching(anchor).workArea, SIZE));
  window.show();
  window.focus();
  return window;
}

/** Explicit Quit: drop the popup without its close-to-hide handling. */
export function destroyQuickChat(): void {
  quickChatWindow()?.destroy();
  quick = undefined;
}
