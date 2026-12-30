import type { HeadlessHostOptions } from '../types/headlessHost';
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
