import type { PoHeadlessSelection } from '../../../exports/headless';
import { observe } from '../../../services/serverTelemetry';
import type { HeadlessHostOptions } from '../types/headlessHost';
import { toError } from './headlessHostSupport';
import type { HeadlessSessionState } from './headlessSessionState';

/** Reports selection steps and slow or failed hooks when the host records telemetry. */
export function createSelectionTelemetry(
  telemetry: HeadlessSessionState['options']['telemetry'],
  sessionId: string,
): Pick<HeadlessHostOptions, 'onSelectionStep' | 'onHookTiming'> {
  return {
    onSelectionStep: telemetry?.recordEvent
      ? (phase, durationMs, packageName, details) =>
          telemetry?.recordEvent?.('po_server.session_selection_step', {
            session_id: sessionId,
            ...details,
            phase,
            duration_ms: durationMs,
            ...(packageName && /^(@[a-z0-9_.-]+\/)?[a-z0-9_.-]+$/i.test(packageName) && packageName.length <= 214
              ? { 'selection.package': packageName }
              : {}),
          })
      : undefined,
    onHookTiming: telemetry?.recordEvent
      ? ({ event, owner, durationMs, tailDrainMs, failed }) => {
          if (event !== 'session_start' && !failed && durationMs < 50 && (tailDrainMs ?? 0) < 50) return;
          return telemetry?.recordEvent?.('po_server.hook_timing', {
            session_id: sessionId,
            event,
            'hook.source': owner,
            duration_ms: Math.round(durationMs),
            ...(tailDrainMs === undefined ? {} : { tail_drain_duration_ms: Math.round(tailDrainMs) }),
            is_error: failed,
          });
        }
      : undefined,
  };
}

/** Times each shutdown step, so a slow stop names the step that held it. */
export function createShutdownTiming(telemetry: HeadlessSessionState['options']['telemetry'], sessionId: string) {
  return async (phase: string, step: () => unknown): Promise<void> => {
    const started = performance.now();
    let failed = true;
    try {
      await step();
      failed = false;
    } finally {
      const durationMs = performance.now() - started;
      if (telemetry?.recordEvent && (failed || durationMs >= 50))
        observe(
          Promise.resolve().then(() =>
            telemetry.recordEvent?.('po_server.session_shutdown_step', {
              session_id: sessionId,
              phase,
              duration_ms: Math.round(durationMs),
              outcome: failed ? 'failure' : 'success',
            }),
          ),
        );
    }
  };
}

export function selectionTiming(
  onStep: HeadlessHostOptions['onSelectionStep'],
  revision: number,
  patch: Partial<PoHeadlessSelection>,
  refreshed: readonly string[],
  batch?: { slots: ReadonlySet<string>; count: number; repeat: number },
) {
  const dirty =
    onStep &&
    ((batch && [...batch.slots].join(',')) ??
      ['preset', 'domains', 'profile', 'state', 'activeLayers', 'extraLayers']
        .filter((axis) => Object.hasOwn(patch, axis) || refreshed.some((item) => item === axis))
        .join(','));
  // One normal timing per phase per revision. Always retain failures and slow package outliers.
  const reported = onStep && new Set<string>();
  const report =
    onStep &&
    ((phase: string, durationMs: number, owner?: string, failed = false): void => {
      if (owner && !failed && durationMs < 50) {
        if (reported?.has(phase)) return;
        reported?.add(phase);
      }
      observe(
        Promise.resolve().then(() =>
          onStep(phase, Math.round(durationMs), owner, {
            revision,
            cause_kind: batch === undefined ? 'selection' : 'contributions',
            merged_mutation_count: batch?.count ?? 0,
            ...(batch && { repeat_count: batch.repeat }),
            dirty_categories_kind: dirty || 'none',
            outcome: failed ? 'failure' : 'success',
          }),
        ),
      );
    });
  const timed = <T>(phase: string, run: () => T | Promise<T>, packageName?: string): T | Promise<T> => {
    if (!report) return run();
    const started = performance.now();
    const done = (failed: boolean): void => report(phase, performance.now() - started, packageName, failed);
    try {
      const result = Promise.resolve(run());
      // Observe the same promise the caller awaits, without another pause before its readiness check.
      void result.then(
        () => done(false),
        () => done(true),
      );
      return result;
    } catch (error) {
      done(true);
      throw toError(error);
    }
  };
  return { report, timed };
}

export function createRefreshTelemetry(options: HeadlessSessionState['options'], sessionId: string) {
  const refreshCounts = new Map<string, number>();
  const lastOutcome = new Map<string, string>();
  const recordRefresh = (
    trigger: 'selection' | 'package' | 'pi',
    outcome: 'deferred' | 'coalesced' | 'unchanged' | 'changed' | 'discarded_closing',
  ): void => {
    if (!options.telemetry?.recordEvent) return;
    const key = trigger + ':' + outcome;
    const count = (refreshCounts.get(key) ?? 0) + 1;
    refreshCounts.set(key, count);
    if (outcome !== 'changed' && lastOutcome.get(trigger) === outcome) return;
    lastOutcome.set(trigger, outcome);
    observe(
      Promise.resolve().then(() =>
        options.telemetry?.recordEvent?.('po_server.tool_surface_refresh', {
          session_id: sessionId,
          trigger,
          outcome,
          count,
        }),
      ),
    );
  };
  return recordRefresh;
}
