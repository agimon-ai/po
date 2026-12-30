import { hostTelemetryBackend } from '@agimon-ai/po-core/serverTelemetry';
import { createPoTelemetry, type PoTraceContext } from '@agimon-ai/po-core/telemetry';

import type { Logger } from '../workflowEngine/type';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';

/** A mounted Workflow never starts or flushes an exporter of its own. */
export function createWorkflowTelemetry(
  runtime: Pick<WorkflowRuntimeContext, 'cwd' | 'baseEnvironment' | 'telemetryHost'>,
  enableTraces?: boolean,
) {
  const serviceName = 'workflow-mcp';
  const host = runtime.telemetryHost;
  const hostMinimumLogLevel = host?.minimumLogLevel;
  const env =
    host === undefined
      ? { ...runtime.baseEnvironment, AGENT_TELEMETRY_DISABLED: '1' }
      : hostMinimumLogLevel !== undefined && runtime.baseEnvironment?.PO_LOG_LEVEL === undefined
        ? { ...runtime.baseEnvironment, PO_LOG_LEVEL: hostMinimumLogLevel }
        : runtime.baseEnvironment;
  return createPoTelemetry({
    serviceName,
    packageName: '@agimon-ai/po-workflow',
    cwd: runtime.cwd,
    env,
    enableLogs: true,
    enableTraces,
    ...(hostMinimumLogLevel === undefined ? {} : { minimumLogLevel: hostMinimumLogLevel }),
    ...(host === undefined
      ? {}
      : { backend: { ...hostTelemetryBackend(host, serviceName), flush: async () => undefined } }),
  });
}
/** Telemetry belongs to the caller's scope. Exporter failures never change a run's outcome. */
export function createWorkflowLogger(baseLogger: Logger): Logger {
  const report = (message: string): boolean => {
    try {
      baseLogger.warn(message);
      return true;
    } catch {
      // A failed diagnostic sink must not replace the workflow result either.
      return false;
    }
  };
  return {
    ...baseLogger,
    debug: baseLogger.debug ? (message: string) => baseLogger.debug!(message) : () => undefined,
    ...(baseLogger.trace ? { trace: (message: string) => baseLogger.trace!(message) } : {}),
    async event(...args) {
      try {
        await baseLogger.event?.(...args);
      } catch {
        report('Workflow telemetry event could not be recorded.');
      }
    },
    async flush() {
      try {
        await baseLogger.flush?.();
      } catch {
        report('Workflow telemetry could not be flushed.');
      }
    },
  };
}

/** Delegate fallback to PoTelemetry, never retry work after a span error. */
export function runWorkflowSpan<T>(
  logger: Logger,
  name: string,
  attributes: Record<string, unknown>,
  work: (context?: PoTraceContext) => Promise<T> | T,
): Promise<T> {
  return logger.runInSpan ? logger.runInSpan(name, attributes, work) : Promise.resolve().then(() => work());
}
