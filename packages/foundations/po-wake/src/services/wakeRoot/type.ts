// po-assistant-terminology: ignore - po-core export, renamed by the core step
import type {
  PoHubSessionExecutionState,
  PoHubSessionService,
  PoSessionAssistant,
} from '@agimon-ai/po-core/hubChannel';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { RecoveryAdmission, WakeSlot } from '../../schemas/wakeRecords';
import type {
  WakeDeadline,
  WakeEvaluatorSettings,
  WakeOwner,
  WakePlan,
  WakePlannerSettings,
} from '../wakeDeadlines/type';
import type { WakeLoad } from '../wakeLoad/type';
import type { WakeOpportunityStore } from '../wakeOpportunityStore/type';

export interface WakeDelivery {
  retry?: true;
  nextAt?: number;
  settled?: Promise<void>;
}

export interface WakeRootOptions {
  /** Await dispatched deliveries inside drain() (single-session Durable Object alarms). Defaults to false on multi-session hosts. */
  awaitDeliveries?: boolean;
}

export interface WakeRoot {
  trustedAssistantSession(owner: WakeOwner): PoSessionAssistant | undefined;
  attach(
    sessionId: string,
    recover: () => Promise<void>,
    due?: (row: WakeDeadline, current: () => Promise<boolean>) => Promise<WakeDelivery>,
    recovery?: (...args: Parameters<RecoveryAdmission>) => Promise<false | { settled: Promise<void> }>,
  ): () => void;
  /** Calls `listener` whenever this session comes live or its assistant designation changes. */
  watch(sessionId: string, listener: () => void): () => void;
  /** A session came live or became, or stopped being, an assistant. */
  sessionChanged(owner: WakeOwner): void;
  /** Wakes a sleeping assistant now instead of at its next check. A live one hears of new work through its own records. */
  wakeSoon(owner: WakeOwner): Promise<void>;
  schedule(owner: WakeOwner, slot: WakeSlot, at: number, preserve?: boolean): Promise<void>;
  cancel(owner: WakeOwner, slot: WakeSlot): Promise<void>;
  planned(owner: WakeOwner): Promise<WakeDeadline | undefined>;
  plan(owner: WakeOwner, plan: WakePlan): Promise<boolean>;
  dropModelPlan(owner: WakeOwner): Promise<void>;
  /** Every armed deadline of one session, for diagnostics. */
  deadlines(owner: WakeOwner): Promise<WakeDeadline[]>;
  /** The host-wide planner choice, shared by every assistant session on this host. */
  planner(): Promise<WakePlannerSettings>;
  /** Replaces the whole choice; an empty object clears it. */
  setPlanner(settings: WakePlannerSettings, expected: WakePlannerSettings): Promise<void>;
  /** The host-wide evaluator choice, shared by every assistant session on this host. */
  evaluator(): Promise<WakeEvaluatorSettings>;
  /** Replaces the whole evaluator choice with compare-and-set; an empty object clears it. */
  setEvaluator(settings: WakeEvaluatorSettings, expected: WakeEvaluatorSettings): Promise<void>;
  /** How long wakes wait and how many turns they have running, since this host started. */
  load?(): WakeLoad;
  /** Host-owned durable Phase 3 opportunity, disposition, and retry store when DB storage is bound. */
  readonly opportunities?: WakeOpportunityStore;
  /** Reads the authoritative host execution state for a live session. Undefined when unavailable. */
  submitScoped?: PoHubSessionService['submitScoped'];
  readExecutionState?(sessionId: string): Promise<PoHubSessionExecutionState | undefined>;
}

export const WAKE_ROOT_CONTRACT = defineServiceContract<WakeRoot>()('po/wake-root', {
  scope: 'host',
  description: 'Host-owned assistant wake deadlines, alarm and session attachment shared by every session.',
});
