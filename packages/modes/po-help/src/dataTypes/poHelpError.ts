import { Data } from 'effect';

import type { PoHelpErrorCode } from '../schemas/helpService';

export class PoHelpError extends Data.TaggedError('PoHelpError')<{
  readonly code: PoHelpErrorCode;
  readonly message: string;
}> {}
