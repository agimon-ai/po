import { Context, Effect, References } from 'effect';

/** A sleeping computer stops timers, so every duty looks again at least this often. */
const LONGEST_WAIT = 3_600_000;
const RETRY = 60_000;

/** An error's own message may hold business data. Only its kind is logged. */
const nameOf = (error: unknown): string => (error instanceof Error ? error.name : typeof error);

export interface DutyLoopOptions {
  /** One full pass. Returns when the next one is due, or undefined when only a change can make work. */
  readonly pass: (stopped: () => boolean) => Promise<number | undefined>;
  readonly onError: (error: unknown) => void;
  readonly now: () => number;
}

/** Runs one pass at a time. A request during a pass gets a pass of its own, and a failed pass is tried again. */
export function createDutyLoop({ pass, onError, now }: DutyLoopOptions) {
  let timer: { readonly at: number; readonly id: ReturnType<typeof setTimeout> } | undefined;
  let requested = false;
  let disposed = false;
  let running: Promise<void> | undefined;

  const wait = (delay: number) => {
    if (disposed) return;
    const at = now() + delay;
    if (timer !== undefined && timer.at <= at) return;
    clearTimeout(timer?.id);
    const id = setTimeout(() => {
      timer = undefined;
      request();
    }, delay);
    // A browser timer is a number and has nothing to release.
    (id as unknown as { unref?: () => void }).unref?.();
    timer = { at, id };
  };
  const run = async () => {
    while (requested && !disposed) {
      requested = false;
      clearTimeout(timer?.id);
      timer = undefined;
      try {
        const next = await pass(() => disposed);
        if (next !== undefined) wait(Math.min(Math.max(next - now(), 0), LONGEST_WAIT));
      } catch (error) {
        if (disposed) return;
        try {
          onError(error);
        } catch (lost) {
          // The host stops taking notices before it runs cleanup. A lost notice must not end this duty.
          Effect.runSyncWith(Context.make(References.MinimumLogLevel, 'Info'))(
            Effect.logWarning(
              '[po-intelligence] A background check failed and could not be reported.',
              nameOf(error),
              nameOf(lost),
            ),
          );
        }
        wait(RETRY);
      }
    }
  };
  function request() {
    if (disposed) return;
    requested = true;
    running ??= run().finally(() => {
      running = undefined;
      if (requested) request();
    });
  }
  return {
    request,
    /** Asks for a pass within this time, so a burst of changes costs one pass. */
    soon: wait,
    idle: () => running ?? Promise.resolve(),
    dispose() {
      disposed = true;
      clearTimeout(timer?.id);
    },
  };
}
