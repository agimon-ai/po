import { Data } from 'effect';

import type { LifecycleHookName } from '../services/turnSeams/type';

export class CatalogError extends Data.TaggedError('CatalogError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class ToolExecutionError extends Data.TaggedError('ToolExecutionError')<{
  readonly reason: 'inactive' | 'stale_declaration' | 'conflicting_call' | 'cancelled' | 'failed';
  readonly callId: string;
  readonly tool: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class ContextError extends Data.TaggedError('ContextError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class LifecycleHookError extends Data.TaggedError('LifecycleHookError')<{
  readonly hook: LifecycleHookName;
  readonly message: string;
  readonly cause?: unknown;
}> {}
