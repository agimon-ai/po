import type { ThinkingLevel } from '@agimon-ai/po-core/sessionProtocol';

import type { WakeSlot } from '../../schemas/wakeRecords';

export interface WakeOwner {
  workspaceId: string;
  sessionId: string;
}

/** Who planned a `self` wake: the assistant itself, or the side planner model. */
export type WakePlanOrigin = 'agent' | 'model';

export interface WakeDeadline extends WakeOwner {
  slot: WakeSlot;
  at: number;
  requestId: string;
  /** `self` rows only: the text to admit, who planned it, and the profile it was planned under. */
  prompt?: string | null;
  origin?: WakePlanOrigin | null;
  profile?: string | null;
}

export interface WakePlan {
  at: number;
  prompt: string;
  origin: WakePlanOrigin;
  /** The applied profile name, or null for none. */
  profile: string | null;
}

/** Host-wide wake planner choice. Absent keys fall back to the current session model and no reasoning. */
export interface WakePlannerSettings {
  /** A tier name (`fast`, `standard`, `strong`) or `provider/model-id`. A tier expands through the host tiers. */
  model?: string;
  thinkingLevel?: ThinkingLevel;
}

/** Host-wide wake evaluator choice. Absent keys fall back to host defaults, planner, or session model. */
export interface WakeEvaluatorSettings {
  /** Ordered explicit provider/model-id preferences. Supersedes the legacy single model. */
  readonly models?: readonly string[];
  readonly enabled?: boolean;
  /** Enables verified SteeringPacket + SteeringDecision evaluation. Defaults to enabled; set to false to use legacy WakeDecision. */
  readonly steeringPacketEnabled?: boolean;
  /** `provider/model-id`. */
  readonly model?: string;
  readonly thinkingLevel?: ThinkingLevel;
  readonly maxTurns?: number;
  readonly timeoutMs?: number;
}
