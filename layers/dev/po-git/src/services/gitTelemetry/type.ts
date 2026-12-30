/** The only event names po-git sends to Logsink; Help queries them by name. */
export type GitTelemetryEvent =
  | 'po.git.operation.completed'
  | 'po.git.operation.failed'
  | 'po.git.reconcile.failed'
  | 'po.git.settle.failed';

/** Fixed tokens beside the operation name. Never git stderr, a remote URL, a path or a token. */
export interface GitTelemetryFields {
  'git.action'?: string;
  'git.status'?: string;
}

export interface GitTelemetry {
  completed(operation: string, fields?: GitTelemetryFields): void;
  failed(
    operation: string,
    error: unknown,
    fields?: GitTelemetryFields,
    event?: Exclude<GitTelemetryEvent, 'po.git.operation.completed'>,
  ): void;
  /** Runs `work` and records it as completed or failed, rethrowing its error. */
  track<T>(operation: string, work: () => Promise<T>): Promise<T>;
  shutdown(): Promise<void>;
}
