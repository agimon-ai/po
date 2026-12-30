import { withShutdownDeadline } from './shutdown';

export interface ShutdownStepOptions {
  /** Override the default timeout in ms. Pass `null` to run without an outer timeout. */
  readonly timeoutMs?: number | null;
}

export interface ShutdownStackOptions {
  readonly notice: (message: string) => void;
  readonly defaultTimeoutMs?: number;
  /** Monotonic deadline shared with enclosing shutdown, including internally timed steps. */
  readonly deadline?: number;
}

export interface ShutdownStack {
  readonly push: (label: string, operation: () => unknown, options?: ShutdownStepOptions) => void;
  readonly runLifo: () => Promise<void>;
  readonly runOrdered: () => Promise<void>;
}

interface RegisteredStep {
  readonly label: string;
  readonly operation: () => unknown;
  readonly timeoutMs: number | null | undefined;
}

/** Run one shutdown step with optional timeout bounding and error isolation. */
export async function runBoundedShutdownStep(
  label: string,
  operation: () => unknown,
  notice: (message: string) => void,
  timeoutMs?: number | null,
): Promise<void> {
  try {
    if (timeoutMs === null) {
      await operation();
    } else {
      await withShutdownDeadline(operation, label, timeoutMs);
    }
  } catch (error) {
    notice(`${label} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Ordered cleanup stack that isolates step failures and bounds each step with a shutdown deadline. */
export function createShutdownStack(options: ShutdownStackOptions): ShutdownStack {
  const { notice, defaultTimeoutMs } = options;
  const steps: RegisteredStep[] = [];

  const execute = async (ordered: readonly RegisteredStep[]): Promise<void> => {
    for (const step of ordered) {
      const effectiveTimeout = step.timeoutMs === undefined ? defaultTimeoutMs : step.timeoutMs;
      const remaining = options.deadline === undefined ? undefined : options.deadline - performance.now();
      if (remaining !== undefined && remaining <= 0) {
        notice(`Shutdown deadline exhausted: ${step.label} cleanup unconfirmed`);
        void runBoundedShutdownStep(step.label, step.operation, notice, null);
        continue;
      }
      const timeout =
        remaining === undefined
          ? effectiveTimeout
          : Math.min(remaining, effectiveTimeout === null ? remaining : (effectiveTimeout ?? 2000));
      await runBoundedShutdownStep(step.label, step.operation, notice, timeout);
    }
  };

  return {
    push(label, operation, stepOptions) {
      steps.push({ label, operation, timeoutMs: stepOptions?.timeoutMs });
    },
    async runLifo() {
      const snapshot = steps.splice(0).reverse();
      await execute(snapshot);
    },
    async runOrdered() {
      const snapshot = steps.splice(0);
      await execute(snapshot);
    },
  };
}
