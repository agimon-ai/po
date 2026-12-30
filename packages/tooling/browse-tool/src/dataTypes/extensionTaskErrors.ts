import { Data } from 'effect';

export class ExtensionTaskTimeoutError extends Data.TaggedError('ExtensionTaskTimeoutError')<{
  readonly message: string;
  readonly targetKey: string | undefined;
  readonly retryAfterMs: number;
}> {
  readonly code = 'BROWSER_EXTENSION_TASK_TIMEOUT';

  get retryable(): boolean {
    return this.targetKey !== undefined;
  }

  get targetState(): 'recovery_required' | 'timed_out' {
    return this.targetKey ? 'recovery_required' : 'timed_out';
  }
}

export class ExtensionTargetRecoveringError extends Data.TaggedError('ExtensionTargetRecoveringError')<{
  readonly targetKey: string;
  readonly legacyRetryAfterMs?: number;
}> {
  readonly code = 'BROWSER_EXTENSION_TARGET_RECOVERING';
  readonly retryable = true;

  get targetState(): 'recovery_required' | 'recovering' {
    return typeof this.legacyRetryAfterMs === 'number' ? 'recovering' : 'recovery_required';
  }

  get retryAfterMs(): number {
    return typeof this.legacyRetryAfterMs === 'number' ? this.legacyRetryAfterMs : 0;
  }

  override get message(): string {
    return typeof this.legacyRetryAfterMs === 'number'
      ? `Browser target ${this.targetKey} is recovering from a timed-out task. Retry after ${this.legacyRetryAfterMs}ms or select another page.`
      : `Browser target ${this.targetKey} requires recovery after a timed-out task. Run browser_handle_dialog, browser_reload, or browser_close_page before retrying regular work.`;
  }
}
