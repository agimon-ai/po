import { Deferred, Effect, Exit } from 'effect';
/**
 * Emulation Tool Handlers - resize_page, handle_dialog, emulate
 *
 * DESIGN PATTERNS:
 * - Chrome windows API for resize
 * - Chrome debugger API for DevTools Protocol
 *
 * CODING STANDARDS:
 * - Use appropriate Chrome APIs
 * - Handle dialog events properly
 * - Clean up debugger attachments
 *
 * AVOID:
 * - Leaving debugger attached
 * - Missing error handling
 */

import type { CallToolResult } from '../../protocol/messages.js';
import { acquireDebuggerSession, type ReleaseDebuggerSession } from '../../utils/debuggerSession.js';
import type { ToolContext } from './index.js';

interface PendingDialogHandler {
  listener: (source: chrome.debugger.Debuggee, eventName: string, params?: object) => void;
  timeoutId: ReturnType<typeof globalThis.setTimeout>;
  releaseDebugger: ReleaseDebuggerSession;
}

const pendingDialogHandlers = new Map<number, PendingDialogHandler>();
const pendingDialogTransitions = new Map<number, Promise<void>>();

async function withDialogTabLock<T>(tabId: number, work: () => Promise<T>): Promise<T> {
  const previous = pendingDialogTransitions.get(tabId) ?? Promise.resolve();
  const gate = Deferred.makeUnsafe<void>();
  const releaseLock = () => {
    Deferred.doneUnsafe(gate, Exit.void);
  };
  const current = Effect.runPromise(Deferred.await(gate));
  const tail = previous.catch(() => {}).then(() => current);
  pendingDialogTransitions.set(tabId, tail);

  await previous.catch(() => {});
  try {
    return await work();
  } finally {
    releaseLock();
    if (pendingDialogTransitions.get(tabId) === tail) {
      pendingDialogTransitions.delete(tabId);
    }
  }
}

async function clearPendingDialogHandler(tabId: number, expected?: PendingDialogHandler): Promise<void> {
  const pending = pendingDialogHandlers.get(tabId);
  if (!pending || (expected !== undefined && pending !== expected)) {
    return;
  }

  globalThis.clearTimeout(pending.timeoutId);
  globalThis.chrome.debugger.onEvent.removeListener(pending.listener);
  pendingDialogHandlers.delete(tabId);
  await pending.releaseDebugger();
}

function isNoDialogError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no dialog|not showing|no javascript dialog/i.test(message);
}

export async function resizePageHandler(
  args: Record<string, unknown>,
  _context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return {
      content: [{ type: 'text', text: 'No active tab' }],
      isError: true,
    };
  }

  const width = args.width as number;
  const height = args.height as number;

  if (!width || !height) {
    return {
      content: [{ type: 'text', text: 'width and height are required' }],
      isError: true,
    };
  }

  try {
    const tab = await globalThis.chrome.tabs.get(tabId);
    if (!tab.windowId) {
      return {
        content: [{ type: 'text', text: 'Cannot find window for tab' }],
        isError: true,
      };
    }

    await globalThis.chrome.windows.update(tab.windowId, {
      width,
      height,
    });

    return {
      content: [{ type: 'text', text: `Page resized to ${width}x${height}` }],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Resize failed';
    return {
      content: [{ type: 'text', text: message }],
      isError: true,
    };
  }
}

export async function handleDialogHandler(
  args: Record<string, unknown>,
  _context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return {
      content: [{ type: 'text', text: 'No active tab' }],
      isError: true,
    };
  }

  const accept = args.accept !== false;
  const promptText = args.promptText as string | undefined;
  const timeout = typeof args.timeout === 'number' ? args.timeout : 5000;
  return withDialogTabLock(tabId, async () => {
    let releaseDebugger: ReleaseDebuggerSession | undefined;
    let pending: PendingDialogHandler | undefined;

    try {
      await clearPendingDialogHandler(tabId);
      releaseDebugger = await acquireDebuggerSession(tabId);
      await globalThis.chrome.debugger.sendCommand({ tabId }, 'Page.enable', {});

      const listener = async (source: chrome.debugger.Debuggee, eventName: string) => {
        if (source.tabId !== tabId || eventName !== 'Page.javascriptDialogOpening') {
          return;
        }

        try {
          await globalThis.chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', {
            accept,
            promptText,
          });
        } finally {
          await clearPendingDialogHandler(tabId, pending);
        }
      };

      const timeoutId = globalThis.setTimeout(() => {
        void clearPendingDialogHandler(tabId, pending);
      }, timeout);
      pending = { listener, timeoutId, releaseDebugger };
      releaseDebugger = undefined;
      pendingDialogHandlers.set(tabId, pending);
      globalThis.chrome.debugger.onEvent.addListener(listener);

      try {
        await globalThis.chrome.debugger.sendCommand({ tabId }, 'Page.handleJavaScriptDialog', {
          accept,
          promptText,
        });
        await clearPendingDialogHandler(tabId, pending);
        return {
          content: [{ type: 'text', text: `Open dialog ${accept ? 'accepted' : 'dismissed'}` }],
        };
      } catch (error) {
        if (!isNoDialogError(error)) {
          throw error;
        }
      }

      return {
        content: [{ type: 'text', text: `Dialog handler armed to ${accept ? 'accept' : 'dismiss'} the next dialog` }],
      };
    } catch (error) {
      if (pending) {
        await clearPendingDialogHandler(tabId, pending);
      }
      await releaseDebugger?.();

      const message = error instanceof Error ? error.message : 'Handle dialog failed';
      return {
        content: [{ type: 'text', text: message }],
        isError: true,
      };
    }
  });
}

export async function emulateHandler(
  args: Record<string, unknown>,
  _context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return {
      content: [{ type: 'text', text: 'No active tab' }],
      isError: true,
    };
  }

  try {
    const releaseDebugger = await acquireDebuggerSession(tabId);

    try {
      const commands: Array<{ method: string; params: Record<string, unknown> }> = [];

      if (args.geolocation) {
        const geo = args.geolocation as { latitude: number; longitude: number; accuracy?: number };
        commands.push({
          method: 'Emulation.setGeolocationOverride',
          params: {
            latitude: geo.latitude,
            longitude: geo.longitude,
            accuracy: geo.accuracy || 100,
          },
        });
      }

      if (args.timezone) {
        commands.push({
          method: 'Emulation.setTimezoneOverride',
          params: { timezoneId: args.timezone },
        });
      }

      if (args.locale) {
        commands.push({
          method: 'Emulation.setLocaleOverride',
          params: { locale: args.locale },
        });
      }

      if (args.colorScheme) {
        commands.push({
          method: 'Emulation.setEmulatedMedia',
          params: {
            features: [{ name: 'prefers-color-scheme', value: args.colorScheme }],
          },
        });
      }

      for (const cmd of commands) {
        await globalThis.chrome.debugger.sendCommand({ tabId }, cmd.method, cmd.params);
      }
    } finally {
      await releaseDebugger();
    }

    return {
      content: [{ type: 'text', text: 'Emulation settings applied' }],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Emulation failed';
    return {
      content: [{ type: 'text', text: message }],
      isError: true,
    };
  }
}
