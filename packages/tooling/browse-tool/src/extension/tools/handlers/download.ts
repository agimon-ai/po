import { Effect } from 'effect';
/**
 * Download Tool Handler - clicks an element and captures the one download it starts
 *
 * Chrome writes the file into `downloadPath` under its download GUID (`allowAndName`),
 * so nothing is read from the person's Downloads folder. The behavior applies to this
 * tab's debugger session only and is reset when the handler finishes.
 */

import type { CallToolResult } from '../../protocol/messages.js';
import { acquireDebuggerSession, type ReleaseDebuggerSession } from '../../utils/debuggerSession.js';
import type { ToolContext } from './index.js';
import { clickHandler } from './input.js';

const DEFAULT_TIMEOUT_MS = 60_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
const MAX_BYTES_LIMIT = 100 * 1024 * 1024;

interface CompletedDownload {
  guid: string;
  suggestedFilename: string;
  receivedBytes: number;
  totalBytes: number;
}

interface DownloadWatch {
  completed: Promise<CompletedDownload>;
  stop(): void;
}

function failure(text: string): CallToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

function bounded(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.floor(value)))
    : fallback;
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value);
}

/** Follows the first download this tab starts and settles when it completes, is canceled or grows too large. */
function watchDownload(tabId: number, maxBytes: number): DownloadWatch {
  let stop = (): void => {};
  const completed = Effect.runPromise(
    Effect.callback<CompletedDownload, { readonly _tag: 'DownloadError'; readonly error: Error }>((resume) => {
      let guid: string | undefined;
      let suggestedFilename = '';
      const listener = (source: chrome.debugger.Debuggee, eventName: string, params?: object) => {
        if (source.tabId !== tabId) return;
        const event = (params ?? {}) as Record<string, unknown>;
        if (eventName === 'Page.downloadWillBegin' && guid === undefined && typeof event.guid === 'string') {
          guid = event.guid;
          suggestedFilename = typeof event.suggestedFilename === 'string' ? event.suggestedFilename : '';
          return;
        }
        if (eventName !== 'Page.downloadProgress' || event.guid !== guid) return;
        const receivedBytes = typeof event.receivedBytes === 'number' ? event.receivedBytes : 0;
        const totalBytes = typeof event.totalBytes === 'number' ? event.totalBytes : receivedBytes;
        if (event.state === 'canceled') {
          resume(Effect.fail({ _tag: 'DownloadError', error: new Error('The download was canceled') }));
        } else if (receivedBytes > maxBytes) {
          resume(
            Effect.fail({
              _tag: 'DownloadError',
              error: new Error(`The download exceeds the size limit of ${maxBytes} bytes`),
            }),
          );
        } else if (event.state === 'completed' && guid !== undefined) {
          resume(Effect.succeed({ guid, suggestedFilename, receivedBytes, totalBytes }));
        }
      };
      globalThis.chrome.debugger.onEvent.addListener(listener);
      stop = () => globalThis.chrome.debugger.onEvent.removeListener(listener);
      return Effect.sync(stop);
    }),
  ).catch((failure: unknown) => {
    throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
      ? failure.error
      : failure;
  });
  // The click may fail first; its error is what the caller sees, not a later download event.
  completed.catch(() => undefined);
  return { completed, stop: () => stop() };
}

function timeoutAfter(timeoutMs: number): { expired: Promise<never>; clear(): void } {
  const controller = new AbortController();
  const expired = Effect.runPromise(
    Effect.sleep(timeoutMs).pipe(
      Effect.flatMap(() =>
        Effect.fail({
          _tag: 'DownloadTimeout' as const,
          error: new Error(`Timed out waiting for the download after ${timeoutMs}ms`),
        }),
      ),
    ),
    { signal: controller.signal },
  ).catch((failure: unknown) => {
    throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
      ? failure.error
      : failure;
  });
  expired.catch(() => undefined);
  return { expired, clear: () => controller.abort() };
}

export async function downloadHandler(
  args: Record<string, unknown>,
  context: ToolContext,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) return failure('No active tab');
  const downloadPath = args.downloadPath;
  if (typeof downloadPath !== 'string' || !isAbsolutePath(downloadPath)) {
    return failure('downloadPath must be an absolute folder path');
  }
  const timeoutMs = bounded(args.timeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
  const maxBytes = bounded(args.maxBytes, DEFAULT_MAX_BYTES, 1, MAX_BYTES_LIMIT);

  let releaseDebugger: ReleaseDebuggerSession | undefined;
  let watch: DownloadWatch | undefined;
  let deadline: ReturnType<typeof timeoutAfter> | undefined;
  let behaviorChanged = false;
  try {
    releaseDebugger = await acquireDebuggerSession(tabId);
    await globalThis.chrome.debugger.sendCommand({ tabId }, 'Page.enable', {});
    watch = watchDownload(tabId, maxBytes);
    behaviorChanged = true;
    await globalThis.chrome.debugger.sendCommand({ tabId }, 'Page.setDownloadBehavior', {
      behavior: 'allowAndName',
      downloadPath,
    });

    const clicked = await clickHandler(args, context, tabId);
    if (clicked.isError) return clicked;

    deadline = timeoutAfter(timeoutMs);
    const download = await Promise.race([watch.completed, deadline.expired]);
    return { content: [{ type: 'text', text: JSON.stringify(download) }] };
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'Download failed');
  } finally {
    deadline?.clear();
    watch?.stop();
    if (behaviorChanged) {
      try {
        await globalThis.chrome.debugger.sendCommand({ tabId }, 'Page.setDownloadBehavior', { behavior: 'default' });
      } catch {
        // Chrome restores the default when the debugger detaches, so a failed reset must not hide the result.
      }
    }
    await releaseDebugger?.();
  }
}
