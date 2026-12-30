/**
 * Event contract for observing workflow runs this process does not host.
 *
 * DESIGN PATTERNS:
 * - Named channels with typed payloads, so a subscriber asks for the one thing
 *   it renders rather than switching over a union
 * - Every payload carries the whole record, because a caller that has the
 *   record needs no follow-up read to answer "whose run, and how is it going"
 *
 * CODING STANDARDS:
 * - Named exports only
 * - Explicit return types on exported members
 *
 * AVOID:
 * - Events the files cannot support. A launch handed to a terminal launcher
 *   writes nothing and never learns its own run key, so there is no
 *   `delegated` event; `runStarted` fires when the run registers itself.
 */

import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { WorkflowOutcome, WorkflowRunRecord, WorkflowStage } from '../../schemas/workflowEngine';
import type { WorkflowInvocation } from '../workflowInvocation';
import type { WorkflowProgressStatus, WorkflowRunPhase } from '../WorkflowProgressService';
import type { WorkflowRegistryService } from '../WorkflowRegistryService';

/** Shared by every event: which run, and its record as last read. */
export interface WorkflowRunEvent {
  record: WorkflowRunRecord;
  runKey: string;
  workspace: string;
}

export interface WorkflowRunJobEvent extends WorkflowRunEvent {
  /** When the run recorded the transition, not when it was observed. */
  at: string;
  index?: number;
  job: string;
  /** `pre` and `post` are phase blocks the engine records as pseudo-jobs. */
  phase: WorkflowRunPhase;
  reason?: string;
  status: WorkflowProgressStatus;
  total?: number;
}

export interface WorkflowRunStepEvent extends WorkflowRunEvent {
  at: string;
  job: string;
  phase: WorkflowRunPhase;
  reason?: string;
  status: WorkflowProgressStatus;
  step: string;
}

export interface WorkflowRunFinishedEvent extends WorkflowRunEvent {
  errorMessage?: string;
  failedJob?: string;
  outcome?: WorkflowOutcome;
  stage: WorkflowStage;
}

export interface WorkflowRunObserverEventMap {
  job: WorkflowRunJobEvent;
  /** The run reached a terminal stage. Emitted once, then the run is dropped. */
  runFinished: WorkflowRunFinishedEvent;
  /** First sighting of a run, including runs already going when observing began. */
  runStarted: WorkflowRunEvent;
  /** The record changed: execution state, staleness, repair pointer, stage. */
  runUpdated: WorkflowRunEvent;
  step: WorkflowRunStepEvent;
}

export type WorkflowRunObserverEventName = keyof WorkflowRunObserverEventMap;

export type WorkflowRunObserverHandler<TName extends WorkflowRunObserverEventName> = (
  event: WorkflowRunObserverEventMap[TName],
) => void;

/** Removes one subscription. Safe to call more than once. */
export type WorkflowRunUnsubscribe = () => void;

/**
 * Watches the registry directory for changes.
 *
 * Injected so a test can drive it directly. Real filesystem notifications are
 * coalesced and occasionally dropped, which makes them impossible to assert on
 * and is why the reconcile sweep, not this, is what makes the observer correct.
 */
export type WorkflowWatchFactory = (path: string, onChange: () => void) => WorkflowWatchHandle;

export interface WorkflowWatchHandle {
  close: () => void;
}

export interface WorkflowRunObserverLogger {
  readonly warn: (message: string, error?: unknown) => void;
}

export interface WorkflowRunObserverOptions {
  /** Coalescing window for filesystem notifications, which arrive in bursts. */
  debounceMs?: number;
  /**
   * Which runs to report. The registry is shared by every repository and every
   * session on the machine, so a caller that owns a subset says so here.
   */
  recordFilter?: (record: WorkflowRunRecord) => boolean;
  /** Safety-net sweep, independent of whether any notification arrived. */
  reconcileIntervalMs?: number;
  watch?: WorkflowWatchFactory;
  registryObserver?: WorkflowRegistryObserver;
  /** Optional invocation boundary for running observer effects; defaults to registry runtime invocation or unmounted adapter. */
  invocation?: WorkflowInvocation;
  /** Optional logger for observer warnings; falls back to Effect.logWarning on the invocation boundary. */
  logger?: WorkflowRunObserverLogger;
}

/** Filesystem observation shared by all session subscribers to a registry. */
export interface WorkflowRegistryObserver {
  subscribe(
    registry: WorkflowRegistryService,
    onChange: () => void,
  ): WorkflowWatchHandle & {
    update(records: WorkflowRunRecord[]): Promise<void>;
  };
  dispose(): void;
}

export const WORKFLOW_REGISTRY_OBSERVER_SERVICE = 'po/workflow-registry-observer';
export const WORKFLOW_REGISTRY_OBSERVER_CONTRACT = defineServiceContract<WorkflowRegistryObserver>()(
  WORKFLOW_REGISTRY_OBSERVER_SERVICE,
  {
    scope: 'host',
    description: 'Observe workflow run registry changes across sessions and broadcast updates.',
  },
);
