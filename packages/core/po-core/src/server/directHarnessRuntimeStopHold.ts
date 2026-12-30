import { STOP_HOLD_TTL_MS, stopHoldActive, type HeldQueue } from '../services/durableQueue';
import type { LaneRuntimeScope } from './directHarnessRuntimeScope';

/** Marks a Stop on the held record; the hold then releases on its own after STOP_HOLD_TTL_MS. */
export function markStopped(record: HeldQueue, now = Date.now()): void {
  record.stopped = true;
  record.stoppedAt = now;
}

/**
 * Ends a Stop hold: what arrived while stopped is delivered and later automatic input (runner, task and team
 * completions, wakes and calendar events) wakes the agent again. `whenExpired` keeps a still-fresh Stop in place.
 */
export async function endStopHold<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  whenExpired = false,
): Promise<void> {
  const current = await scope.readRecord();
  if (!current.stopped || (whenExpired && stopHoldActive(current))) return;
  const released = await scope.changeRecord((record) => {
    if (!record.stopped || (whenExpired && stopHoldActive(record))) return false;
    record.paused = false;
    delete record.stopped;
    delete record.stoppedAt;
    delete record.abortOperationId;
    delete record.resumeOnStart;
    return true;
  });
  if (!released) return;
  await scope.publish();
  void scope.dispatch().catch((error) => scope.emit({ type: 'error', code: 'dispatch', error: String(error) }));
}

/**
 * Releases a Stop once its window passes. Expired or legacy Stops release at once; a fresh one is checked again
 * when its window ends, so a trigger held meanwhile still resumes the agent without anyone pressing Resume.
 */
export async function armStopRelease<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
): Promise<void> {
  const record = await scope.readRecord();
  if (!record.stopped) return;
  if (!stopHoldActive(record)) return endStopHold(scope, true);
  const delay = Math.max(0, (record.stoppedAt ?? 0) + STOP_HOLD_TTL_MS - Date.now()) + 1;
  setTimeout(() => {
    if (scope.disposePromise || scope.state.disposed) return;
    void endStopHold(scope, true).catch((error) =>
      scope.emit({ type: 'error', code: 'dispatch', error: String(error) }),
    );
  }, delay);
}
