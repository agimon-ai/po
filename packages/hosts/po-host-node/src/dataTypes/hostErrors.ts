import { Data } from 'effect';

export class NodeNetworkError extends Data.TaggedError('NodeNetworkError')<{ readonly cause: unknown }> {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

export class RuntimeMetricsError extends Data.TaggedError('RuntimeMetricsError')<{ readonly cause: unknown }> {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

export class WorkerThreadStartError extends Data.TaggedError('WorkerThreadStartError')<{ readonly cause: unknown }> {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

export class ForwardedError extends Data.TaggedError('ForwardedError')<{ readonly cause: unknown }> {}
