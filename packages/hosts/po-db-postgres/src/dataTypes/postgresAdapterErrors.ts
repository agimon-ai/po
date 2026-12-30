import { Data } from 'effect';

/** A SERIALIZABLE transaction kept failing with a serialization failure or deadlock. */
export class PostgresRetryExhaustedError extends Data.TaggedError('PostgresRetryExhaustedError')<{
  readonly message: string;
  readonly attempts: number;
  readonly sqlState: string;
  readonly cause: unknown;
}> {}

/** A schema name that is not a plain lowercase identifier. */
export class InvalidPostgresSchemaError extends Data.TaggedError('InvalidPostgresSchemaError')<{
  readonly message: string;
  readonly schema: string;
}> {}

/** A transaction handle used after its callback settled. */
export class PostgresTransactionClosedError extends Data.TaggedError('PostgresTransactionClosedError')<{
  readonly message: string;
}> {}
