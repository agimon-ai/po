import type { LogMetricsRecorder } from '../metrics';
import type { LogMetricsService } from '../metricsStore/type';

export interface MetricsForwarderOptions {
  /** The bound service, looked up on every record because a host binds it after this plugin loads. */
  readonly resolve: () => LogMetricsService | undefined;
  /** Told when a batch could not be recorded. It never receives the failure's own message. */
  readonly onDiagnostic?: (message: string) => void;
  /** Epoch milliseconds a record is stamped with. Defaults to the host clock. */
  readonly now?: () => number;
}

export interface MetricsForwarder extends LogMetricsRecorder {
  /** Sends what is waiting. It never rejects: a failure goes to `onDiagnostic`. */
  flush(): Promise<void>;
}
