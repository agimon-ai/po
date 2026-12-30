import type { PoWorkspaceCacheErrorCode } from '@agimon-ai/po-contract';
import { Data } from 'effect';

export class WorkspaceCacheError extends Data.TaggedError('WorkspaceCacheError')<{
  readonly code: PoWorkspaceCacheErrorCode;
  readonly message: string;
  readonly cause?: unknown;
}> {}
