/** Runs work where this object was made, not where it was asked for. The request or script that starts a run on the
 * screen can end long before it, and the host refuses everything that still belongs to an ended request. */
export class OwnContext {
  readonly #queue: (() => void)[] = [];
  #wake: () => void = () => undefined;

  constructor() {
    void this.#loop();
  }

  /** Starts the work in a moment. The work handles its own failures. */
  run(work: () => void): void {
    this.#queue.push(work);
    this.#wake();
  }

  async #loop(): Promise<never> {
    for (;;) {
      const next = this.#queue.shift();
      if (next) next();
      // Each await comes back in the context of this loop, whoever wakes it.
      else
        await new Promise<void>((resolve) => {
          this.#wake = resolve;
        });
    }
  }
}
