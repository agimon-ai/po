import { Data } from 'effect';

import type { ExecutionErrorCode, FileErrorCode } from '../schemas/env';

export class FileError extends Data.TaggedError('FileError')<{
  readonly code: FileErrorCode;
  readonly message: string;
  readonly path?: string;
  readonly cause?: unknown;
  readonly nativeCode?: string;
  readonly syscall?: string;
  readonly dest?: string;
}> {}

export class ExecutionError extends Data.TaggedError('ExecutionError')<{
  readonly code: ExecutionErrorCode;
  readonly message: string;
  readonly cause?: unknown;
  /** Spill file of a command that timed out or was aborted after its output crossed the spill thresholds. */
  readonly spillPath?: string;
}> {}
