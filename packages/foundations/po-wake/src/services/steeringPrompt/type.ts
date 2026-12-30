import type { SteeringPacket } from '@agimon-ai/po-core/intelligence';

import type { WakeRecord, WakeSlot } from '../../schemas/wakeRecords';

export const STEERING_LINK_TYPES = [
  'satisfies',
  'contributes-to',
  'blocked-by',
  'unblocks',
  'scheduled-before',
  'owned-by',
  'supersedes',
  'conflicts-with',
  'already-handled-by',
] as const;

export type SteeringLinkType = (typeof STEERING_LINK_TYPES)[number];

/** Explicit typed relationship between two opaque packet evidence IDs or refs. */
export interface SteeringTypedLink {
  readonly type: SteeringLinkType;
  readonly fromId: string;
  readonly toId: string;
  readonly note?: string;
}

/** Work the host itself found due. The host checks it again right before the hand-over, so a decision may cite it. */
export interface DueWork {
  readonly id: string;
  readonly record: WakeRecord;
}

export interface SteeringEvaluationPromptInput {
  /** Everything the assistant has standing, due or not. */
  readonly records?: readonly WakeRecord[];
  readonly guidance?: readonly string[];
  readonly setups?: readonly { readonly source: string; readonly lines: readonly string[] }[];
  /** The assistant's own note for a wake it planned. */
  readonly selfPrompt?: string;
  readonly checkpointHint?: string;
  readonly slot: WakeSlot;
  readonly now: number;
  readonly timeZone?: string;
  readonly periodMs?: number;
  readonly minPeriodMs?: number;
  readonly maxPeriodMs?: number;
  readonly maxTurns: number;
  readonly timeoutMs: number;
  readonly packet: SteeringPacket;
  readonly typedLinks?: readonly SteeringTypedLink[];
  /** Explicit host-verified coordination targets. Empty or omitted disables `intent: "coordinate"`. */
  readonly supportedCoordinationTargets?: readonly string[];
  /** Optional explicit flag controlling whether `intent: "coordinate"` is permitted. */
  readonly supportsCoordination?: boolean;
}
