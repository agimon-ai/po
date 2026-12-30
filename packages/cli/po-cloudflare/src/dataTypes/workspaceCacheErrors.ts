import type { PoWorkspaceCacheErrorCode } from '@agimon-ai/po-contract';
import { Data } from 'effect';

export class PoWorkspaceCacheError extends Data.TaggedError('PoWorkspaceCacheError')<{
  readonly code: PoWorkspaceCacheErrorCode;
  readonly message: string;
  readonly cause?: unknown;
}> {}
