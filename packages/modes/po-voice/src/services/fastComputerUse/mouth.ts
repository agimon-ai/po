import type { OnDelivery } from './contextTimeline';

/** One voice for everyone. Lines never overlap, and talking does not hold up the hands. */
export class Mouth {
  #last: Promise<unknown> = Promise.resolve();
  #lines = 0;
  constructor(
    private readonly speak: (text: string, signal: AbortSignal, onDelivery?: OnDelivery) => Promise<boolean>,
    /** A step line that could not be said. Nobody waits for it, so it is reported here. */
    private readonly failed: () => void,
  ) {}

  /** Service settlement is not evidence that a person heard the line. */
  async say(text: string, signal: AbortSignal, onDelivery?: OnDelivery): Promise<boolean> {
    const before = this.#last;
    let done!: () => void;
    const finished = new Promise<void>((resolve) => {
      done = resolve;
    });
    // Cancelling a waiter must not let the next line overtake the active speaker.
    this.#last = before.then(() => finished);
    this.#lines++;
    let terminal = false;
    const deliver: OnDelivery = (state) => {
      if (terminal || (signal.aborted && state !== 'interrupted')) return false;
      terminal = state !== 'started';
      return onDelivery?.(state) ?? false;
    };
    let cancel!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      cancel = resolve;
    });
    signal.addEventListener('abort', cancel, { once: true });
    try {
      signal.throwIfAborted();
      await Promise.race([before, cancelled]);
      signal.throwIfAborted();
      return await this.speak(text, signal, onDelivery && deliver);
    } finally {
      signal.removeEventListener('abort', cancel);
      this.#lines--;
      done();
      deliver(signal.aborted ? 'interrupted' : 'unknown');
    }
  }

  /** Starts the line and returns at once. An old line about a step that has passed helps nobody, so it is skipped. */
  sayNow(text: string, signal: AbortSignal, onDelivery?: OnDelivery): boolean {
    if (this.#lines) return false;
    void this.say(text, signal, onDelivery).catch(() => {
      if (!signal.aborted) this.failed();
    });
    return true;
  }
}
