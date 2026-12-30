export interface WakeWaitSummary {
  readonly count: number;
  readonly medianMs: number;
  readonly longestMs: number;
}

/**
 * How long wakes wait and how much work they start, since this host started. Only numbers: no session, name or text.
 * The delivery limit bounds checks being handed over, not turns running, so the two are counted apart.
 */
export interface WakeLoad {
  /** From the moment a wake first fell due, across retries, until it was handled. Latest 500. */
  readonly dueToHandled?: WakeWaitSummary;
  /** From a wake starting a turn until that turn finished. Latest 500. */
  readonly deliveredToFinished?: WakeWaitSummary;
  /** Wakes due now that have not been handled, including retries. */
  readonly waiting: number;
  readonly longestWaitingMs?: number;
  /** Turns a wake started that have not finished. A long one is hung work, so it is not part of the waits above. */
  readonly running: number;
  readonly longestRunningMs?: number;
  readonly mostRunning: number;
}
