import { Data } from 'effect';

import type { RecordingSinkErrorReason } from '../services/RecordingSink.js';

export class RecordingSinkError extends Data.TaggedError('RecordingSinkError')<{
  readonly reason: RecordingSinkErrorReason;
  readonly message: string;
  readonly tempPath?: string;
  readonly outputPath?: string;
  readonly cause?: unknown;
}> {}
