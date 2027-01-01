export const TASK_EVENT = {
  autonomy: 'po_task.autonomy',
  transcriptDeferred: 'po_task.transcript_deferred',
  notificationFailed: 'po_task.notification_failed',
  storeReadFailed: 'po_task.store_read_failed',
  storeQuarantined: 'po_task.store_quarantined',
  storeLockTimeout: 'po_task.store_lock_timeout',
  storeLockBreakFailed: 'po_task.store_lock_break_failed',
  storeWatchFailed: 'po_task.store_watch_failed',
  storeListenerFailed: 'po_task.store_listener_failed',
  storeSweepFailed: 'po_task.store_sweep_failed',
  sessionStartFailed: 'po_task.session_start_failed',
  sessionStartDegraded: 'po_task.session_start_degraded',
  sessionStartStep: 'po_task.session_start_step',
  reminderFailed: 'po_task.reminder_failed',
  toolFailed: 'po_task.tool_failed',
  delegationRequestFailed: 'po_task.delegation_request_failed',
  delegationStartFailed: 'po_task.delegation_start_failed',
  delegationResponseFailed: 'po_task.delegation_response_failed',
  delegationSettleFailed: 'po_task.delegation_settle_failed',
  // Warn-level, one per failed or timed-out run (never cancelled), carrying the run's error.
  delegationFailed: 'po_task.delegation_failed',
  delegationTimedOut: 'po_task.delegation_timed_out',
  delegationOrphaned: 'po_task.delegation_orphaned',
  // Info-level lifecycle events. These are the measurement pair: the shape of
  // the brief that went out, and the cost of the run it produced.
  delegationAssigned: 'po_task.delegation_assigned',
  delegationCompleted: 'po_task.delegation_completed',
} as const;

export type TaskEventName = (typeof TASK_EVENT)[keyof typeof TASK_EVENT];
export type TaskErrorAttributes = Record<string, string | number | boolean>;
export type TaskErrorSink = (event: TaskEventName, error: unknown, attributes?: TaskErrorAttributes) => void;
export type TaskEventSink = (event: TaskEventName, attributes?: TaskErrorAttributes) => void;

/** Host-neutral telemetry port consumed by Task services and store adapters. */
export interface TaskFailureReporter {
  error: TaskErrorSink;
  warn: TaskErrorSink;
  /** Info-level event sink. Required so an unwired reporter fails to compile. */
  event: TaskEventSink;
}
