import { Data } from 'effect';

/**
 * A store found a stored schema this package does not open (an older, unsupported version). Nothing was written.
 * One class for every package: `@agimon-ai/po-agent` re-exports it.
 */
export class UnsupportedSchemaError extends Data.TaggedError('UnsupportedSchemaError')<{
  readonly message: string;
  readonly version: number;
  readonly namespace?: string;
}> {}

/** A store found a stored schema newer than this package writes. Nothing was written; update Po to open it. */
export class NewerSchemaError extends Data.TaggedError('NewerSchemaError')<{
  readonly message: string;
  readonly version: number;
  readonly minReader?: number;
  readonly namespace?: string;
}> {}

/** A migration that already ran changed in code. Shipped migrations are immutable. */
export class MigrationChecksumMismatchError extends Data.TaggedError('MigrationChecksumMismatchError')<{
  readonly message: string;
  readonly version: number;
  readonly expected: string;
  readonly actual: string;
  readonly namespace?: string;
}> {}

/** A dialect-specific operation was used on a connection of another dialect. */
export class UnsupportedDialectError extends Data.TaggedError('UnsupportedDialectError')<{
  readonly message: string;
  readonly dialect: string;
}> {}

/** An operation needs a capability this connection lacks (for example savepoints on a Durable Object). */
export class UnsupportedCapabilityError extends Data.TaggedError('UnsupportedCapabilityError')<{
  readonly message: string;
  readonly capability: string;
}> {}
