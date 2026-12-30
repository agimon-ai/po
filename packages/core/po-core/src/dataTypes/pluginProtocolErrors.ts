import { Data } from 'effect';

export class PoPluginCallError extends Data.TaggedError('PoPluginCallError')<{
  readonly code: 'INVALID_CALL' | 'METHOD_NOT_FOUND' | 'INVALID_INPUT' | 'INVALID_OUTPUT';
  readonly message: string;
}> {}
