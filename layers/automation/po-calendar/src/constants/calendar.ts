/** Pending start deadline, not a running-job timeout. */
export const DEFAULT_CALENDAR_PENDING_EXPIRY_MS = 60 * 60 * 1000;
export const MIN_INTERVAL_SECONDS = 30;
/** Retired timer identity, retained to reject wake events written by older versions. */
export const CALENDAR_ASSISTANT_FALLBACK_SOURCE = {
  packageName: '@agimon-ai/po-calendar',
  // po-assistant-terminology: ignore - persisted calendar externalId
  externalId: 'bot-wake-fallback',
};
/** Retired routine timer identity, retained to reject events written by older versions. */
export const CALENDAR_ASSISTANT_ROUTINE_SOURCE = {
  packageName: '@agimon-ai/po-calendar',
  // po-assistant-terminology: ignore - persisted calendar externalId
  externalId: 'bot-routine-wake',
};
export const MAX_INTERVAL_SECONDS = 3600;
export const MAX_RANDOM_DELAY_SECONDS = 3600;
export const MAX_CALENDAR_PROMPT_LENGTH = 32768;
/** Serialized size and nesting limits for plugin action input. */
export const MAX_CALENDAR_JSON_BYTES = 16384;
export const MAX_CALENDAR_JSON_DEPTH = 16;
/** Longest action summary Calendar keeps on an occurrence. */
export const MAX_CALENDAR_SUMMARY_LENGTH = 2048;
/** Wall-clock time an agent may give for a one-off event, read in the schedule's zone: `2026-05-01T09:00`. */
export const CALENDAR_LOCAL_TIME_PATTERN = '^(\\d{4}-\\d{2}-\\d{2})T(\\d{2}:\\d{2})(?::(\\d{2}))?$';
/** Frozen schema also used by isolated SQLite Durable Objects. */
export const CALENDAR_NOTICES_SQL =
  'CREATE TABLE IF NOT EXISTS calendar_notices (occurrence_id TEXT PRIMARY KEY, data TEXT NOT NULL)';
export const CALENDAR_WORKER_SQL = [
  'CREATE TABLE IF NOT EXISTS calendar_worker_inbox (id TEXT PRIMARY KEY, phase TEXT NOT NULL, data TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS calendar_worker_receives (id TEXT PRIMARY KEY, request_id TEXT NOT NULL)',
  CALENDAR_NOTICES_SQL,
];
export const CALENDAR_HOST_SQL = [
  `CREATE TABLE IF NOT EXISTS calendar_queue_sequence (id INTEGER PRIMARY KEY, value INTEGER NOT NULL)`,
  `INSERT OR IGNORE INTO calendar_queue_sequence VALUES (1, 0)`,
  `CREATE TABLE IF NOT EXISTS calendar_queue_reservations (occurrence_id TEXT PRIMARY KEY, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS calendar_queue_requests (id TEXT PRIMARY KEY, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS calendar_outbox (occurrence_id TEXT PRIMARY KEY, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS calendar_events (id TEXT PRIMARY KEY, data TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS calendar_profile_grants (
  event_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, snapshot_digest TEXT NOT NULL, data TEXT NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS calendar_occurrences (
  id TEXT PRIMARY KEY, event_id TEXT NOT NULL, revision INTEGER NOT NULL,
  due_at INTEGER NOT NULL, data TEXT NOT NULL,
  UNIQUE(event_id, revision, due_at)
)`,
  `CREATE INDEX IF NOT EXISTS calendar_occurrences_event ON calendar_occurrences(event_id, due_at,id)`,
  CALENDAR_NOTICES_SQL,
];

export const CALENDAR_WORKER_INDEX_SQL = [
  "CREATE INDEX IF NOT EXISTS calendar_worker_inbox_actionable ON calendar_worker_inbox(phase,id) WHERE phase NOT IN ('acked','rejected')",
];
export const CALENDAR_REQUEST_SQL = [
  'ALTER TABLE calendar_queue_requests ADD COLUMN expires_at BIGINT',
  'CREATE INDEX calendar_queue_requests_expiry ON calendar_queue_requests(expires_at) WHERE expires_at IS NOT NULL',
];
