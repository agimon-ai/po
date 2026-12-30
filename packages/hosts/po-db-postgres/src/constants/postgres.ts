/** The schema Po's host tables live in when the open target names none. */
export const POSTGRES_DEFAULT_SCHEMA = 'po_host';
/** SQLSTATEs a SERIALIZABLE transaction retries: serialization failure and deadlock. */
export const POSTGRES_RETRYABLE_SQLSTATES = ['40001', '40P01'] as const;
export const POSTGRES_DEFAULT_RETRY = { maxAttempts: 5, baseDelayMs: 10, maxDelayMs: 250 } as const;
export const POSTGRES_DEFAULT_MAX_CONNECTIONS = 10;
/** Unquoted, lowercase identifiers only: schema names are interpolated into DDL. */
export const POSTGRES_SCHEMA_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/u;
export const POSTGRES_INT8_OID = 20;
export const POSTGRES_NUMERIC_OID = 1700;
/** Significant digits a double holds exactly; longer numerics stay strings. */
export const POSTGRES_SAFE_NUMERIC_DIGITS = 15;
