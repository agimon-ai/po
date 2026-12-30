import { Data } from 'effect';

import type { IntelligenceNamespaceFailureCode } from '../services/intelligenceNamespace/types';

/** Typed error thrown for invalid, unauthorized, cancelled, or unavailable namespace calls. */
export class IntelligenceNamespaceError extends Data.TaggedError('IntelligenceNamespaceError')<{
  readonly code: IntelligenceNamespaceFailureCode;
  readonly message: string;
}> {}
