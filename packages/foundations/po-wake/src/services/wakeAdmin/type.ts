import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { ProfileRuntimeSnapshot, ProfileWakeDefaults, WakeDefaultsEdit } from '@agimon-ai/po-profile';

import type { WakeDescription } from '../wake/type';
import type { WakeEvaluatorSettings, WakePlannerSettings } from '../wakeDeadlines/type';
import type { WakeLoad } from '../wakeLoad/type';

export interface WakeAdminOptions {
  readonly sessionId: string;
  readonly agent: PoHeadlessHostService;
  /** The selected profile, read per call. */
  readonly profile: () => ProfileRuntimeSnapshot | undefined;
  /** The ready applied profile snapshot (undefined while loading, invalidated, or failed). */
  readonly appliedProfile?: () => ProfileRuntimeSnapshot | undefined;
  /** The host's wake-only profile writer, read per call so a reloaded host's replacement is used. */
  readonly defaults: () => ProfileWakeDefaults | undefined;
  readonly describe: () => Promise<WakeDescription>;
  /** The host-wide planner choice, shared by every assistant session on this host. */
  readonly planner: {
    read(): Promise<WakePlannerSettings>;
    write(settings: WakePlannerSettings, expected: WakePlannerSettings): Promise<void>;
  };
  /** The host-wide evaluator choice, shared by every assistant session on this host. */
  readonly evaluator?: {
    read(): Promise<WakeEvaluatorSettings>;
    write(settings: WakeEvaluatorSettings, expected: WakeEvaluatorSettings): Promise<void>;
  };
  /** How long wakes wait and how many turns they have running on this host. */
  readonly load?: () => WakeLoad | undefined;
  /** Queues a re-apply of this session's profile after the current tool round; undefined where the host has none. */
  readonly refresh: () => (() => Promise<void>) | undefined;
  readonly translate?: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;
}

/** What the person approved and replay writes: the whole merged block, under the revision it was merged from. */
export interface WakeDefaultsWrite {
  readonly profile: string;
  readonly wake: NonNullable<WakeDefaultsEdit>;
  /** Immutable captured prior wake block at resolve() time so reconnect cards show the exact reviewed diff. */
  readonly previousWake?: {
    readonly period?: string;
    readonly minPeriod?: string;
    readonly maxPeriod?: string;
    readonly prompt?: string;
  };
  readonly expectedRevision: string;
}

/** What the person approved and replay writes: the whole planner choice, and the one it replaces. */
export interface WakePlannerWrite {
  readonly settings: WakePlannerSettings;
  readonly expected: WakePlannerSettings;
}

/** What the person approved and replay writes: the whole evaluator choice, and the one it replaces. */
export interface WakeEvaluatorWrite {
  readonly settings: WakeEvaluatorSettings;
  readonly expected: WakeEvaluatorSettings;
}
