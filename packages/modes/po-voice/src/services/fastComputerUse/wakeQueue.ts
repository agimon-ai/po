/** All that travels to the main agent. It reads the rest from the shared record. */
export const wakeText = (marker: number, reason: string): string =>
  '<fast_review marker="' + marker + '" reason="' + reason + '"/>';

export interface Wake {
  readonly marker: number;
  readonly reason: string;
  /** False once nobody needs the answer any more. */
  readonly current: () => boolean;
  /** Resolves when the main agent is through with it. */
  readonly send: (requestId: string) => Promise<void>;
  /** The main agent could not be reached. */
  readonly lost: () => void;
}

interface Entry extends Wake {
  state: 'queued' | 'sent' | 'read';
}

/** What the main agent is woken for, newest first. Only one wake at a time is on its way, because the main agent takes
 * waiting messages in the order they came. Once it has read that one, a newer reason follows at once, and an older one
 * when the newer is done. A reason that no longer matters is dropped. */
export class WakeQueue {
  #entries: Entry[] = [];

  /** A newer question of the same kind takes the place of one that is still waiting. */
  push(wake: Wake): void {
    this.#entries = this.#entries.filter(({ state, reason }) => state !== 'queued' || reason !== wake.reason);
    this.#entries.push({ ...wake, state: 'queued' });
    this.#next();
  }

  /** Whether the main agent still has this one before it. */
  has(marker: number): boolean {
    return this.#entries.some((entry) => entry.marker === marker);
  }

  /** The main agent makes a request. `includes` says whether a text is part of it. */
  read(includes: (text: string) => boolean): void {
    const sent = this.#entries.find(({ state }) => state === 'sent');
    if (!sent || !includes(wakeText(sent.marker, sent.reason))) return;
    sent.state = 'read';
    this.#next();
  }

  clear(): void {
    this.#entries = [];
  }

  #next(): void {
    if (this.#entries.some(({ state }) => state === 'sent')) return;
    while (this.#entries.at(-1)?.current() === false) this.#entries.pop();
    const newest = this.#entries.at(-1);
    if (newest?.state === 'queued') void this.#send(newest);
  }

  /** An uncertain delivery is tried once more with the same id, so it never arrives twice. */
  async #send(entry: Entry): Promise<void> {
    entry.state = 'sent';
    const requestId = 'fast-review:' + crypto.randomUUID();
    const open = () => this.#entries.includes(entry) && entry.current();
    let done = false;
    for (let attempt = 0; attempt < 2 && !done && open(); attempt++)
      done = await entry.send(requestId).then(
        () => true,
        () => false,
      );
    if (!done && open()) entry.lost();
    if (!this.#entries.includes(entry)) return;
    this.#entries = this.#entries.filter((other) => other !== entry);
    this.#next();
  }
}
