import { type Static, Type } from 'typebox';

import { defineServiceContract, defineServerEvent } from './serverScope';

/** Service that owns pull-based background-work contributions for sessions. */
export const PO_BACKGROUND_WORK_SERVICE = 'po/background-work';
/**
 * Snapshot invalidation only. Consumers must reread the authoritative service snapshot
 * and must not infer current work from the event payload.
 */
export const PO_BACKGROUND_WORK_CHANGED_EVENT =
  defineServerEvent<PoBackgroundWorkChanged>('po/background-work/changed');

export const BackgroundProviderWorkItemSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    sessionId: Type.String({ minLength: 1 }),
    label: Type.Optional(Type.String({ minLength: 1 })),
    status: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);
export type BackgroundProviderWorkItem = Static<typeof BackgroundProviderWorkItemSchema>;

export const BackgroundWorkItemSchema = Type.Object(
  { ...BackgroundProviderWorkItemSchema.properties, provider: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);
export type BackgroundWorkItem = Static<typeof BackgroundWorkItemSchema>;

/** The idle check: it holds a settled session while it decides whether the session finished or waits for the person. */
export const PO_IDLE_CHECK_WORK_PROVIDER = 'po-idle-check';
/** A live voice call. It only keeps package reloads away: a reload replaces the session and would end the call. */
export const PO_LIVE_CALL_WORK_PROVIDER = 'po-live-call';
const RUNNER_WORK_PROVIDER = 'po-runner';
const RUNNING_STATUS = 'running';

/** Runners, subagents and settled-session code review whose ownership keeps a settled session open. */
export const BACKGROUND_WORK_HOLDING_PROVIDERS: readonly string[] = [
  RUNNER_WORK_PROVIDER,
  'team-direct-runs',
  'po-task',
  'po-codemode-background',
  'po-lint',
  PO_IDLE_CHECK_WORK_PROVIDER,
];

/** Missing runner status retains ownership until completion admission succeeds. */
export function holdsSettledSession(item: BackgroundWorkItem): boolean {
  if (!BACKGROUND_WORK_HOLDING_PROVIDERS.includes(item.provider)) return false;
  return item.provider !== RUNNER_WORK_PROVIDER || item.status === undefined || item.status === RUNNING_STATUS;
}

/** Status of a long-lived process nothing awaits (dev server, watcher). It never holds a session. */
export const BACKGROUND_SERVICE_STATUS = 'service';

/** Work whose completion someone awaits: everything except services. */
export function awaitsCompletion(item: BackgroundProviderWorkItem): boolean {
  return item.status !== BACKGROUND_SERVICE_STATUS;
}

/** Safety net for an awaited command that never exits: after this it stops holding a settled session. */
export const BACKGROUND_RUNNER_DEADLINE_MS = 60 * 60_000;

/** Pending completions and subagents still hold after the running-command deadline. */
export function holdsSettledSessionAfterRunnerDeadline(item: BackgroundWorkItem): boolean {
  return holdsSettledSession(item) && !(item.provider === RUNNER_WORK_PROVIDER && item.status === RUNNING_STATUS);
}

export interface BackgroundWorkProvider {
  readonly provider: string;
  /**
   * Returns the current authoritative work set. Items must use their owning session ID.
   * Publish work before releasing asynchronous launch ownership, and retain terminal items
   * until the session accepts their completion handoff or a durable fallback owns delivery.
   */
  listActiveWork(): readonly BackgroundProviderWorkItem[];
}

export interface BackgroundWorkProviderHandle {
  readonly provider: string;
  readonly generation: string;
  /** Announces that the provider's pull-based snapshot changed. This carries no snapshot state. */
  update(): void;
  dispose(): void;
}

export interface PoBackgroundWorkSnapshot {
  readonly items: readonly BackgroundWorkItem[];
  readonly errors: readonly { readonly provider: string; readonly message: string }[];
}

export interface PoBackgroundWorkChanged {
  readonly provider: string;
  readonly generation: string;
  readonly kind: 'registered' | 'updated' | 'unregistered';
}

export interface PoBackgroundWorkService {
  /** Changes when the owning coordination service is replaced. */
  readonly generation: string;
  register(provider: BackgroundWorkProvider): BackgroundWorkProviderHandle;
  /** Returns an authoritative snapshot, filtered to an exact session when supplied. */
  snapshot(sessionId?: string): PoBackgroundWorkSnapshot;
}

/** The session's background-work coordinator, as the key Effect plugins inject and provide it by. */
export const PO_BACKGROUND_WORK_CONTRACT = defineServiceContract<PoBackgroundWorkService>()(
  PO_BACKGROUND_WORK_SERVICE,
  {
    scope: 'session',
    description: 'Report and snapshot the background work that keeps a settled session open.',
  },
);
