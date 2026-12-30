import { browseLog } from '../../utils/logger.js';

interface DebuggerSession {
  attachPromise: Promise<void>;
  references: number;
}

export type ReleaseDebuggerSession = () => Promise<void>;

const debuggerSessions = new Map<number, DebuggerSession>();
const pendingDetaches = new Map<number, Promise<void>>();

export async function acquireDebuggerSession(tabId: number): Promise<ReleaseDebuggerSession> {
  let session = debuggerSessions.get(tabId);
  while (!session) {
    const pendingDetach = pendingDetaches.get(tabId);
    if (pendingDetach) {
      await pendingDetach;
      session = debuggerSessions.get(tabId);
      continue;
    }
    session = {
      attachPromise: globalThis.chrome.debugger.attach({ tabId }, '1.3'),
      references: 0,
    };
    debuggerSessions.set(tabId, session);
  }

  try {
    await session.attachPromise;
  } catch (error) {
    if (debuggerSessions.get(tabId) === session) {
      debuggerSessions.delete(tabId);
    }
    throw error;
  }

  session.references += 1;
  let released = false;

  return async () => {
    if (released) {
      return;
    }
    released = true;
    session.references -= 1;
    if (session.references > 0 || debuggerSessions.get(tabId) !== session) {
      return;
    }

    debuggerSessions.delete(tabId);
    let detachPromise!: Promise<void>;
    detachPromise = (async () => {
      try {
        await globalThis.chrome.debugger.detach({ tabId });
      } catch {
        // Chrome may already have detached the target. Never mask the original operation's outcome.
        browseLog.debug('Chrome debugger detach was not confirmed. Releasing the local session.');
      } finally {
        if (pendingDetaches.get(tabId) === detachPromise) {
          pendingDetaches.delete(tabId);
        }
      }
    })();
    pendingDetaches.set(tabId, detachPromise);
    await detachPromise;
  };
}

/**
 * Forget a tab's session when Chrome detaches the debugger on its own (tab closed,
 * DevTools opened, user clicked Cancel on the debugging bar). Without this the
 * cached, already-resolved attach promise makes later commands fail with
 * "Debugger is not attached". Pattern from playwriter extension/src/background.ts.
 */
export function forgetDebuggerSession(tabId: number): void {
  debuggerSessions.delete(tabId);
}
