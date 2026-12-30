/**
 * Transport Error
 *
 * DESIGN PATTERNS:
 * - Custom error class with error codes for programmatic handling
 * - Error cause chaining for debugging
 *
 * CODING STANDARDS:
 * - Use semantic error names
 * - Include error codes for categorization
 * - Support cause chaining via options
 *
 * AVOID:
 * - Generic error messages without codes
 * - Losing original error context
 */

import { Data } from 'effect';

/** Error codes for transport operations */
export type TransportErrorCode = 'TRANSPORT_START_FAILED' | 'TRANSPORT_STOP_FAILED' | 'CONNECTION_FAILED';

/**
 * Error thrown when transport operations fail.
 * Includes specific error codes and supports cause chaining.
 */
export class TransportError extends Data.TaggedError('TransportError')<{
  readonly message: string;
  readonly code: TransportErrorCode;
  readonly cause?: unknown;
}> {}
