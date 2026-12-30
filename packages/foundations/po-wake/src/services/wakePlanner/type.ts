import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { ThinkingLevel } from '@agimon-ai/po-core/sessionProtocol';

export interface WakePlannerInput {
  /** The host-wide planner model, else the current session model, `provider/model-id`. */
  model: string;
  /** The host-wide planner reasoning level; unset keeps the no-reasoning default. */
  thinkingLevel?: ThinkingLevel;
  execution: Pick<PoHeadlessExecutionContext, 'session' | 'textCompletion' | 'toolCompletion'>;
  /** Bounded standing-work lines, already shortened. */
  lines: readonly string[];
  periodMs: number;
  timeZone?: string;
  now: number;
  signal: AbortSignal;
  timeoutMs?: number;
  /** Revalidate host authority after transcript reads, immediately before completion. */
  authorize?: () => Promise<boolean>;
}

/** What the side model chose. `unavailable` means the selected model cannot be served here. */
export type WakePlannerDecision =
  | { kind: 'schedule'; delayMs: number; prompt: string }
  | { kind: 'keep' }
  | { kind: 'unavailable' };
