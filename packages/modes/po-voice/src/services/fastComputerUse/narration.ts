/** Live may take this long to begin after it was told something. */
const START_MS = 2_500;
/** Live says a few words every second. After this silence the end of its line was lost. */
const QUIET_MS = 3_000;

/** The words that show where a line is now. Whatever was said before them can be about something else. */
const NEWEST_WORDS = 8;

/** The newest words of a line that is still being said: its last sentence, or the end of it. */
export function newestWords(line: string): string {
  const sentence = line
    .trim()
    .split(/(?<=[.!?…。！？])\s*/u)
    .filter(Boolean);
  const last = sentence.at(-1) ?? '';
  // A sentence that has only begun says little about where the line goes.
  const words = (last.split(/\s+/u).length < 3 ? line.trim() : last).split(/\s+/u);
  return words.slice(-NEWEST_WORDS).join(' ');
}

/** Follows the line that Live is saying, from the words of the call itself. Every state runs out alone, so an event that
 * never arrives cannot hold the work. */
export class Narration {
  #told = 0;
  #heard = 0;

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** Live got something to talk about. */
  told(): void {
    this.#told = this.now() + START_MS;
  }

  /** More words of the line arrived. */
  words(): void {
    this.#told = 0;
    this.#heard = this.now() + QUIET_MS;
  }

  /** The line is over, or the call is. */
  finished(): void {
    this.#told = 0;
    this.#heard = 0;
  }

  get speaking(): boolean {
    return this.now() < this.#heard;
  }

  /** It was told something and has not begun yet. */
  get starting(): boolean {
    return !this.speaking && this.now() < this.#told;
  }
}
