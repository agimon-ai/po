import { Data } from 'effect';

import type { PageLifecycleErrorReason } from '../services/PageLifecycle.js';

export class PageLifecycleError extends Data.TaggedError('PageLifecycleError')<{
  readonly reason: PageLifecycleErrorReason;
  readonly message: string;
  readonly id?: string;
  readonly browserId?: string;
  readonly generation?: number;
}> {}
