import { WorkflowLifecycleError } from '../../dataTypes/workflowErrors';
import type { createWorkflowTelemetry } from '../workflowTelemetry';

const WINDOW_MS = 30_000;
const MAX_TRACKED = 64;

/** Session-generation local. Only diagnostics are combined, never operations or their retries. */
export function createLifecycleWarnings(
  telemetry: Pick<ReturnType<typeof createWorkflowTelemetry>, 'recordWarning' | 'recordEvent'>,
  sessionId: string,
) {
  const active = new Map<string, { signature: string; until: number; repeated: number }>();
  const attributes = (phase: string, repeated: number) => ({
    session_id: sessionId,
    phase,
    'workflow.repeat_count': repeated,
  });
  const report = (error: unknown, phase = 'other', target = ''): void => {
    const key = JSON.stringify([phase, target]);
    const previous = active.get(key);
    // Never fingerprint arbitrary errors, structured context or nested causes. Keep private text local.
    const signature =
      phase !== 'other' &&
      error instanceof WorkflowLifecycleError &&
      error.cause === undefined &&
      Object.keys(error.context).length === 0 &&
      error.message.length <= 512 &&
      error.code.length <= 128 &&
      target.length <= 512
        ? JSON.stringify([error.code, error.message])
        : undefined;
    const now = Date.now();
    if (previous && previous.signature === signature && now < previous.until) {
      previous.repeated++;
      return;
    }
    active.delete(key);
    if (signature) {
      if (active.size >= MAX_TRACKED) active.delete(active.keys().next().value!);
      active.set(key, { signature, until: now + WINDOW_MS, repeated: 0 });
    }
    void telemetry.recordWarning(
      'po_workflow.session_lifecycle_failed',
      error,
      attributes(phase, previous?.repeated ?? 0),
    );
  };
  const track = (phase: string, work: Promise<unknown>, target = ''): Promise<void> => {
    const key = JSON.stringify([phase, target]);
    const atStart = active.get(key);
    const count = atStart?.repeated;
    return work.then(
      () => {
        const previous = active.get(key);
        if (!previous || previous !== atStart || previous.repeated !== count) return;
        active.delete(key);
        void telemetry.recordEvent('po_workflow.session_lifecycle_recovered', attributes(phase, previous.repeated));
      },
      (error: unknown) => report(error, phase, target),
    );
  };
  return { report, track };
}
