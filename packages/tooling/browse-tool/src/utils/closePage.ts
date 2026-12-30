import { Effect } from 'effect';

import type { PageEntry } from '../services/PageRegistry.js';
import { browseLog } from './logger.js';

/** The registry calls a bounded close needs. */
export interface ClosePageRegistry {
  holdsContext?: (id: string) => boolean;
  findByBrowser(browserId: string): readonly PageEntry[];
  remove(pageId: string): void;
}

function within(work: Promise<unknown>, timeoutMs: number, message: string): Promise<void> {
  return Effect.runPromise(
    Effect.raceFirst(
      Effect.tryPromise({
        try: () => work.then(() => undefined),
        catch: (error) => ({ _tag: 'CloseError' as const, error }),
      }),
      Effect.sleep(timeoutMs).pipe(
        Effect.flatMap(() => Effect.fail({ _tag: 'CloseTimeout' as const, error: new Error(message) })),
      ),
    ),
  ).catch((failure: unknown) => {
    throw typeof failure === 'object' && failure !== null && '_tag' in failure && 'error' in failure
      ? failure.error
      : failure;
  });
}

/**
 * Closes one Playwright page within `timeoutMs`. When the close hangs or fails, the page's context is closed instead
 * if no other page lives in that browser, and the entry leaves the registry either way, so one wedged page never fails
 * every later close. Throws, after cleaning up, when the page itself could not be closed.
 */
export async function closePageWithinDeadline(
  entry: PageEntry,
  registry: ClosePageRegistry,
  timeoutMs: number,
): Promise<void> {
  const { page } = entry;
  if (!page) throw new Error(`Page "${entry.id}" has no Playwright page to close.`);
  try {
    if (!page.isClosed()) await within(page.close(), timeoutMs, `Owned page "${entry.id}" cleanup timed out.`);
  } catch (error) {
    // NOTE: a page whose context close also hangs keeps its id in the browser's page set, so that browser waits
    // for the full idle reaper instead of the zero-page one. Kill the process here if that ever leaks for real.
    const alone = registry.findByBrowser(entry.browserId).every((other) => other.id === entry.id);
    if (entry.context && alone && !registry.holdsContext?.(entry.browserId))
      await within(entry.context.close(), timeoutMs, 'context close timed out').catch((contextError: unknown) => {
        // Best effort: the page's own failure is what the caller hears about, and the entry is dropped regardless.
        browseLog.warn('[closePage] Context fallback close failed.', { pageId: entry.id, contextError });
      });
    registry.remove(entry.id);
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Owned page "${entry.id}" could not be closed: ${reason}`);
  }
  registry.remove(entry.id);
}
