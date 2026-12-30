import { Data } from 'effect';

import type { BrowserCapacityErrorReason } from '../services/BrowserCapacity.js';

export class BrowserCapacityError extends Data.TaggedError('BrowserCapacityError')<{
  readonly reason: BrowserCapacityErrorReason;
  readonly message: string;
  readonly ownerId?: string;
}> {}
