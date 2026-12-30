import { Effect } from 'effect';

/**
 * Process-wide cap on concurrent story builds and renders. Each one runs Vite and Tailwind in
 * this process (about 1 GB at peak), so sessions rendering at once share these slots.
 */
// NOTE: fixed at 2 to stay well under a 4 GiB heap; make it configurable if hosts differ.
const MAX_CONCURRENT_RENDERS = 2;

export type RenderSlotPriority = 'normal' | 'low';

export interface RenderSlotOptions {
  readonly priority?: RenderSlotPriority;
}

interface Waiter {
  readonly priority: RenderSlotPriority;
  readonly grant: () => void;
}

let active = 0;
const waiting: Waiter[] = [];

function takeNextWaiter(): Waiter | undefined {
  const normalIndex = waiting.findIndex((waiter) => waiter.priority === 'normal');
  if (normalIndex !== -1) {
    return waiting.splice(normalIndex, 1)[0];
  }
  return waiting.shift();
}

/**
 * Runs task once a render slot is free. Normal-priority callers (interactive previews and reviews)
 * preempt queued low-priority callers (background thumbnails); FIFO within the same priority.
 * Aborting removes a queued waiter.
 */
export async function withRenderSlot<T>(
  task: () => Promise<T>,
  signal?: AbortSignal,
  options?: RenderSlotOptions,
): Promise<T> {
  signal?.throwIfAborted();
  const priority: RenderSlotPriority = options?.priority ?? 'normal';
  if (active >= MAX_CONCURRENT_RENDERS) {
    await Effect.runPromise(
      Effect.callback<void, unknown>((resume) => {
        const waiter: Waiter = {
          priority,
          grant: () => {
            signal?.removeEventListener('abort', onAbort);
            resume(Effect.void);
          },
        };
        const onAbort = () => {
          const index = waiting.indexOf(waiter);
          if (index !== -1) waiting.splice(index, 1);
          resume(Effect.fail(signal!.reason));
        };
        waiting.push(waiter);
        signal?.addEventListener('abort', onAbort, { once: true });
        return Effect.sync(() => {
          signal?.removeEventListener('abort', onAbort);
          const index = waiting.indexOf(waiter);
          if (index !== -1) waiting.splice(index, 1);
        });
      }),
    );
  } else {
    active++;
  }
  try {
    return await task();
  } finally {
    // Hand the slot straight to the next waiter so a new arrival cannot jump the queue.
    const next = takeNextWaiter();
    if (next) next.grant();
    else active--;
  }
}
