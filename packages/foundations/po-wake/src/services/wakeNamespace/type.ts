import type { WakePlanOrigin } from '../wakeDeadlines/type';

/** Writes this session's one planned wake. Undefined when the session is not a live assistant. */
export type WakePlanner = (
  delayMs: number,
  prompt: string,
  origin: WakePlanOrigin,
) => Promise<{ at: number; written: boolean } | undefined>;

export interface WakeNamespaceOptions {
  sessionId: string;
  plan: WakePlanner;
  now?: () => number;
}
