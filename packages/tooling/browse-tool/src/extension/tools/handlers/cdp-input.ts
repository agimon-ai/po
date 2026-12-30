import { Effect } from 'effect';
/**
 * CDP Input Dispatch Utilities
 *
 * Uses chrome.debugger Input domain to dispatch mouse and keyboard events
 * that produce isTrusted: true, avoiding bot detection.
 */

import { liveDispatch, type LiveBrowseExecutionFence } from '../../../utils/liveDispatch.js';
import { acquireDebuggerSession } from '../../utils/debuggerSession.js';

async function withDebugger<T>(tabId: number, fn: (tabId: number) => Promise<T>): Promise<T> {
  const releaseDebugger = await acquireDebuggerSession(tabId);
  try {
    return await fn(tabId);
  } finally {
    await releaseDebugger();
  }
}

function inputSender(fence?: LiveBrowseExecutionFence) {
  const dispatch = fence && liveDispatch(fence);
  return (target: chrome.debugger.Debuggee, method: string, params: Record<string, unknown>) => {
    const send = () => globalThis.chrome.debugger.sendCommand(target, method, params);
    return dispatch ? dispatch(send) : send();
  };
}

interface ClickOptions {
  x: number;
  y: number;
  button?: 'left' | 'middle' | 'right';
  clickCount?: number;
  modifiers?: number;
}

export async function cdpClick(tabId: number, options: ClickOptions, fence?: LiveBrowseExecutionFence): Promise<void> {
  const send = inputSender(fence);
  const { x, y, button = 'left', clickCount = 1, modifiers = 0 } = options;

  await withDebugger(tabId, async (tid) => {
    await send({ tabId: tid }, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      modifiers,
    });

    for (let i = 0; i < clickCount; i++) {
      await send({ tabId: tid }, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button,
        clickCount: i + 1,
        modifiers,
      });
      await send({ tabId: tid }, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button,
        clickCount: i + 1,
        modifiers,
      });
    }
  });
}

export async function cdpHover(tabId: number, x: number, y: number): Promise<void> {
  await withDebugger(tabId, async (tid) => {
    await globalThis.chrome.debugger.sendCommand({ tabId: tid }, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
    });
  });
}

interface TypeOptions {
  text: string;
  delay?: number;
}

export async function cdpType(tabId: number, options: TypeOptions): Promise<void> {
  const { text, delay } = options;
  const baseDelay = typeof delay === 'number' ? delay : 50;

  await withDebugger(tabId, async (tid) => {
    for (const char of text) {
      await globalThis.chrome.debugger.sendCommand({ tabId: tid }, 'Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: char,
      });
      await globalThis.chrome.debugger.sendCommand({ tabId: tid }, 'Input.dispatchKeyEvent', {
        type: 'char',
        key: char,
        text: char,
        unmodifiedText: char,
      });
      await globalThis.chrome.debugger.sendCommand({ tabId: tid }, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: char,
      });

      if (baseDelay > 0) {
        const jitter = Math.random() * baseDelay * 0.4 - baseDelay * 0.2;
        await Effect.runPromise(Effect.sleep(baseDelay + jitter));
      }
    }
  });
}

export async function cdpFill(
  tabId: number,
  x: number,
  y: number,
  value: string,
  fence?: LiveBrowseExecutionFence,
): Promise<void> {
  const send = inputSender(fence);
  await withDebugger(tabId, async (tid) => {
    // Triple-click to select all text (works universally across platforms)
    for (let i = 1; i <= 3; i++) {
      await send({ tabId: tid }, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        clickCount: i,
      });
      await send({ tabId: tid }, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        clickCount: i,
      });
    }

    // Type value character by character
    for (const char of value) {
      await send({ tabId: tid }, 'Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: char,
      });
      await send({ tabId: tid }, 'Input.dispatchKeyEvent', {
        type: 'char',
        key: char,
        text: char,
        unmodifiedText: char,
      });
      await send({ tabId: tid }, 'Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: char,
      });
    }
  });
}

const KEY_MAP: Record<string, { key: string; code: string; keyCode: number }> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  Space: { key: ' ', code: 'Space', keyCode: 32 },
};

function resolveKeyDef(key: string): { key: string; code: string; keyCode: number } {
  if (KEY_MAP[key]) return KEY_MAP[key];
  if (key.length === 1) {
    return { key, code: `Key${key.toUpperCase()}`, keyCode: key.toUpperCase().charCodeAt(0) };
  }
  return { key, code: key, keyCode: 0 };
}

function computeModifierFlags(modifiers?: string[]): number {
  if (!modifiers) return 0;
  let flags = 0;
  for (const mod of modifiers) {
    if (mod === 'Alt') flags |= 1;
    else if (mod === 'Control' || mod === 'Ctrl') flags |= 2;
    else if (mod === 'Meta' || mod === 'Command') flags |= 4;
    else if (mod === 'Shift') flags |= 8;
  }
  return flags;
}

export async function cdpPressKey(
  tabId: number,
  key: string,
  modifiers?: string[],
  fence?: LiveBrowseExecutionFence,
): Promise<void> {
  const send = inputSender(fence);
  const flags = computeModifierFlags(modifiers);
  const keyDef = resolveKeyDef(key);

  await withDebugger(tabId, async (tid) => {
    await send({ tabId: tid }, 'Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: keyDef.key,
      code: keyDef.code,
      windowsVirtualKeyCode: keyDef.keyCode,
      modifiers: flags,
    });
    await send({ tabId: tid }, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: keyDef.key,
      code: keyDef.code,
      windowsVirtualKeyCode: keyDef.keyCode,
      modifiers: flags,
    });
  });
}
