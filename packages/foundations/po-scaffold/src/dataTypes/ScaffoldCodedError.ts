import { Data } from 'effect';

import type { ScaffoldErrorCode } from '../types/scaffold';

export class ScaffoldCodedError extends Data.TaggedError('ScaffoldCodedError')<{
  readonly code: ScaffoldErrorCode;
  readonly detail: string;
  readonly cause?: unknown;
  readonly status?: number;
}> {
  override get message(): string {
    return this.detail.startsWith(`[${this.code}]`) ? this.detail : `[${this.code}] ${this.detail}`;
  }
}
