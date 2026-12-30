import { Data } from 'effect';

import type { BrowserLifecycleErrorReason } from '../services/BrowserLifecycle.js';

export class BrowserLifecycleError extends Data.TaggedError('BrowserLifecycleError')<{
  readonly reason: BrowserLifecycleErrorReason;
  readonly message: string;
  readonly key?: string;
  readonly browserId?: string;
  readonly generation?: number;
}> {}
