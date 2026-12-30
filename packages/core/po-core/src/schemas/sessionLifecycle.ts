import { defineServiceContract } from './serverScope';

export const PO_SESSION_LIFECYCLE_SERVICE = 'po/session-lifecycle';

export type PoSessionLifecycleState =
  | 'dormant'
  | 'opening'
  | 'waiting_profile'
  | 'waiting_provider'
  | 'waiting_plugin'
  | 'ready'
  | 'stopping'
  | 'failed'
  | 'paused'
  | 'removed';

export type PoSessionLifecycleTrigger = 'create' | 'boot' | 'wake' | 'retry';

export interface PoSessionLifecycleSnapshot {
  readonly sessionId: string;
  readonly state: PoSessionLifecycleState;
  /** ISO time the session entered this state. */
  readonly since: string;
  /** Unique on this hub instance; 0 before the first open. */
  readonly attemptId: number;
  readonly trigger?: PoSessionLifecycleTrigger;
  /** A host-defined code, never provider error text or profile contents. */
  readonly reason?: string;
}

export type PoSessionLifecycleListener = (
  current: PoSessionLifecycleSnapshot,
  previous: PoSessionLifecycleState | undefined,
) => void;

/** A session's own lifecycle. Observer and gate registrations are owned by the session scope. */
export interface PoSessionLifecycle {
  snapshot(): PoSessionLifecycleSnapshot | undefined;
  subscribe(listener: PoSessionLifecycleListener): () => void;
  /** Register during activation or startup hooks. Resolving admits startup; rejecting fails this attempt. */
  registerGate(id: string, ready: (signal: AbortSignal) => void | Promise<void>): () => void;
}

export const PO_SESSION_LIFECYCLE_CONTRACT = defineServiceContract<PoSessionLifecycle>()(PO_SESSION_LIFECYCLE_SERVICE, {
  scope: 'session',
  description: "Observe and gate a session's own lifecycle transitions.",
});
