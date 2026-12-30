import type { PoHeadlessExecutionContext } from '../../schemas/headlessSession';

/** Which part of oversized text to keep. */
export type ToolTextRetain = 'head' | 'tail' | 'head-tail';

/** Limits and retention for one model-facing text. Every limit is optional; an absent limit is not enforced. */
export interface ToolTextLimits {
  /** UTF-8 bytes, marker included. */
  readonly maxBytes?: number;
  /** UTF-16 code units (JavaScript string length), marker included. */
  readonly maxChars?: number;
  /** Lines, marker line included. */
  readonly maxLines?: number;
  readonly retain: ToolTextRetain;
  /** Share of the budget kept from the start for `head-tail`, between 0 and 1. Defaults to 0.5. */
  readonly headRatio?: number;
}

export interface BoundToolTextOptions extends ToolTextLimits {
  readonly text: string;
  /**
   * Persists the full text once, only when it was trimmed, and returns where it went (such as a log path).
   * Injected by the host; a failure leaves the trimmed text in place and `spillPath` absent.
   */
  readonly spill?: (full: string) => Promise<string>;
}

/** Trimmed text and exactly what was left out. */
export interface BoundToolTextResult {
  /** The text to hand to the model, within every limit, with one explicit omission marker when trimmed. */
  readonly text: string;
  readonly truncated: boolean;
  readonly originalChars: number;
  readonly originalBytes: number;
  readonly originalLines: number;
  readonly omittedChars: number;
  readonly omittedBytes: number;
  readonly omittedLines: number;
  /** Where `spill` saved the full text, when it ran and succeeded. */
  readonly spillPath?: string;
}

/** Only the host-stamped field `forModel` reads. */
export type ToolOutputContext = Pick<PoHeadlessExecutionContext, 'invocation'>;
