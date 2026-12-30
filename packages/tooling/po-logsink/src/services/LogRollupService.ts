import type { LogStorageService, SqliteDatabase } from './LogStorageService.js';
import { checkQueryAbort } from './queryCancellation.js';

export const SCHEMA_VERSION = 2;
export const FOLD_VERSION = 1;

export function bucketStart(timestamp: number, minutes: 1 | 15): number {
  const width = minutes * 60_000;
  return Math.floor(timestamp / width) * width;
}

// SQLite remainder is signed, including for pre-epoch timestamps.
function bucketSql(timestamp: string, width: number): string {
  return `(${timestamp} - ((${timestamp} % ${width} + ${width}) % ${width}))`;
}

function invalidate(source: 'old' | 'new'): string {
  return `INSERT INTO log_rollup_coverage(granularity,bucket_start,fold_version,complete,dirty,mutation_count)
    VALUES (1,${bucketSql(source + '.timestamp', 60000)},0,0,1,1),
           (15,${bucketSql(source + '.timestamp', 900000)},0,0,1,1)
    ON CONFLICT(granularity,bucket_start) DO UPDATE SET dirty=1, mutation_count=mutation_count+1;`;
}

function aggregate(keys: string[], counters: string[], samples = false): string {
  const metrics = counters.includes('first_rowid');
  const dimensions = [metrics ? 'has_session' : 'session_id', ...keys, 'dims_key'];
  const numericKeys = samples
    ? ['has_input', 'input_tokens', 'has_output', 'output_tokens', 'has_total', 'total_tokens']
    : [];
  return `(bucket_start INTEGER NOT NULL,
    ${metrics ? "session_id TEXT NOT NULL DEFAULT ''," : ''}
    ${dimensions.map((key) => key + " TEXT NOT NULL DEFAULT ''").join(',')},
    ${[...numericKeys, ...counters].map((key) => key + ' INTEGER NOT NULL DEFAULT 0').join(',')},
    ${samples ? '' : 'first_ms INTEGER NOT NULL, last_ms INTEGER NOT NULL,'}
    PRIMARY KEY(bucket_start,${[...dimensions, ...numericKeys].join(',')})) WITHOUT ROWID`;
}

const tables = {
  log_rollup_state: `(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    schema_version INTEGER NOT NULL, fold_version INTEGER NOT NULL,
    backfill_1m_before_ms INTEGER, backfill_15m_before_ms INTEGER,
    backfill_complete INTEGER NOT NULL DEFAULT 0 CHECK(backfill_complete IN (0,1)),
    rowid_bounds_valid INTEGER NOT NULL DEFAULT 1 CHECK(rowid_bounds_valid IN (0,1)))`,
  log_rollup_coverage: `(granularity INTEGER NOT NULL CHECK(granularity IN (1,15)),
    bucket_start INTEGER NOT NULL, fold_version INTEGER NOT NULL,
    complete INTEGER NOT NULL CHECK(complete IN (0,1)), dirty INTEGER NOT NULL DEFAULT 0 CHECK(dirty IN (0,1)),
    mutation_count INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(granularity,bucket_start)) WITHOUT ROWID`,
  log_time_rowid_buckets: `(bucket_start INTEGER PRIMARY KEY,min_rowid INTEGER NOT NULL,max_rowid INTEGER NOT NULL,
    row_count INTEGER NOT NULL CHECK(row_count>0),CHECK(min_rowid<=max_rowid))`,
  log_stats_15m: aggregate(['service', 'signal_type', 'level'], ['records']),
  // dims_key preserves unresolved workflow identity, classification, model and provider.
  log_metrics_15m: aggregate(
    ['service', 'signal_type'],
    [
      'records',
      'input_tokens',
      'total_prompt_tokens',
      'output_tokens',
      'cached_input_tokens',
      'cache_write_tokens',
      'reasoning_output_tokens',
      'total_tokens',
      'usage_event_count',
      'measured_requests',
      'hit_requests',
      'measured_prompt_tokens',
      'measured_cached_tokens',
      'calls',
      'errors',
      'issues',
      'failure_flags',
      'first_rowid',
      'last_rowid',
      'measured_results',
      'text_units',
      'max_text_units',
      'body_units',
      'max_body_units',
      'original_units',
      'spilled_saved_calls',
      'spilled_unavailable_calls',
    ],
  ),
  log_tool_samples_15m: aggregate(['service', 'tool_name'], ['samples'], true),
  log_usage_15m: aggregate(
    ['usage_type', 'item_name', 'package_name'],
    ['calls', 'successes', 'failures', 'blocked', 'pending', 'recovered', 'warnings', 'unknown'],
  ),
};
const triggers = {
  logs_rollup_ai: `INSERT ON logs BEGIN ${invalidate('new')} END`,
  logs_rollup_ad: `DELETE ON logs BEGIN ${invalidate('old')} END`,
  logs_rollup_au: `UPDATE ON logs BEGIN ${invalidate('old')} ${invalidate('new')} END`,
};

function state(db: SqliteDatabase) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='log_rollup_state'").get()) return undefined;
  return db.prepare('SELECT * FROM log_rollup_state WHERE singleton=1').get();
}

// Rotating heads use a single attached aggregate database. SQLite's multi-file
// commit protocol requires disk-backed rollback journals, not two WALs.
export function initializeRotatingHead(db: SqliteDatabase, path: string) {
  const shared = new Set(['log_stats_15m', 'log_metrics_15m', 'log_tool_samples_15m', 'log_usage_15m']);
  if (!path || path === ':memory:' || path.startsWith('file:')) throw new Error('Expected a metrics file');
  db.prepare('ATTACH DATABASE ? AS metrics').run(path);
  for (const schema of ['main', 'metrics']) {
    if (db.prepare(`PRAGMA ${schema}.journal_mode=DELETE`).get()?.journal_mode !== 'delete')
      throw new Error('Cannot enable atomic rotation');
    db.exec(`PRAGMA ${schema}.synchronous=FULL`);
  }
  return immediate(db, () => {
    const existing = db.prepare("SELECT name FROM metrics.sqlite_master WHERE type='table'").all();
    const marker = db.prepare("SELECT name FROM main.sqlite_master WHERE name='rotation_head'").get();
    if (existing.length && !existing.some((r) => r.name === 'rotation_metrics'))
      throw new Error('Unrecognized metrics file');
    if (!marker && (state(db) || db.prepare('SELECT 1 FROM logs LIMIT 1').get()))
      throw new Error('Rotation requires a fresh head');
    if (marker && !existing.length) throw new Error('Missing rotation metrics');
    db.exec(
      'CREATE TABLE IF NOT EXISTS metrics.rotation_metrics(version INTEGER PRIMARY KEY, next_id INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS main.rotation_head(version INTEGER PRIMARY KEY)',
    );
    if (!existing.length) db.prepare('INSERT INTO metrics.rotation_metrics VALUES (?,0)').run(SCHEMA_VERSION);
    if (!marker) db.prepare('INSERT INTO main.rotation_head VALUES (?)').run(SCHEMA_VERSION);
    if (
      db.prepare('SELECT version FROM metrics.rotation_metrics').get()?.version !== SCHEMA_VERSION ||
      db.prepare('SELECT version FROM main.rotation_head').get()?.version !== SCHEMA_VERSION
    )
      throw new Error('Incompatible rotation schema');
    for (const [name, definition] of Object.entries(tables)) {
      const schema = shared.has(name) ? 'metrics' : 'main';
      if (shared.has(name) && existing.length && !existing.some((r) => r.name === name))
        throw new Error('Incomplete rotation metrics');
      db.exec(`CREATE TABLE IF NOT EXISTS ${schema}.${name} ${definition}`);
    }
    db.prepare(
      'INSERT OR IGNORE INTO log_rollup_state(singleton,schema_version,fold_version,backfill_complete) VALUES(1,?,?,1)',
    ).run(SCHEMA_VERSION, FOLD_VERSION);
    for (const [name, definition] of Object.entries(triggers))
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${definition}`);
    return true;
  });
}

function intact(db: SqliteDatabase): boolean {
  const names = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','trigger')")
      .all()
      .map((row) => row.name),
  );
  return [...Object.keys(tables), ...Object.keys(triggers)].every((name) => names.has(name));
}

export function probeRollups(db: SqliteDatabase): boolean {
  try {
    const row = state(db);
    return row?.schema_version === SCHEMA_VERSION && row.fold_version === FOLD_VERSION && intact(db);
  } catch {
    return false;
  }
}

function immediate(db: SqliteDatabase, work: () => boolean): boolean {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function initializeRollups(db: SqliteDatabase): boolean {
  if (probeRollups(db)) return true;
  return immediate(db, () => {
    const row = state(db);
    if (row && (row.schema_version !== SCHEMA_VERSION || Number(row.fold_version) > FOLD_VERSION)) return false;
    if (row?.fold_version === FOLD_VERSION && intact(db)) return true;
    for (const [name, definition] of Object.entries(tables))
      db.exec(`CREATE TABLE IF NOT EXISTS ${name} ${definition}`);
    for (const [name, definition] of Object.entries(triggers))
      db.exec(`CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${definition}`);
    db.exec(
      'CREATE INDEX IF NOT EXISTS log_rollup_dirty_idx ON log_rollup_coverage(granularity,bucket_start) WHERE dirty=1',
    );
    // A lost trigger or aggregate makes prior completion claims unsafe.
    for (const name of Object.keys(tables)) {
      if (name !== 'log_rollup_state') db.exec('DELETE FROM ' + name);
    }
    const latest = db.prepare('SELECT MAX(timestamp) AS ts FROM logs INDEXED BY logs_timestamp_idx').get()?.ts;
    db.prepare(`INSERT INTO log_rollup_state(singleton,schema_version,fold_version,backfill_1m_before_ms,backfill_15m_before_ms,backfill_complete)
      VALUES(1,?,?,?,?,?) ON CONFLICT(singleton) DO UPDATE SET fold_version=excluded.fold_version,
      backfill_1m_before_ms=excluded.backfill_1m_before_ms,backfill_15m_before_ms=excluded.backfill_15m_before_ms,
      backfill_complete=excluded.backfill_complete`).run(
      SCHEMA_VERSION,
      FOLD_VERSION,
      latest == null ? null : bucketStart(Number(latest), 1) + 60000,
      latest == null ? null : bucketStart(Number(latest), 15) + 900000,
      latest == null ? 1 : 0,
    );
    return true;
  });
}

export function compactLogs(db: SqliteDatabase): void {
  const row = state(db);
  if (row && !probeRollups(db)) throw new Error('Cannot compact incompatible log rollups');
  if (row) db.exec('UPDATE log_rollup_state SET rowid_bounds_valid=0');
  db.exec('VACUUM');
  immediate(db, () => {
    db.exec("INSERT INTO logs_search(logs_search) VALUES('rebuild')");
    if (row)
      db.exec(`DELETE FROM log_time_rowid_buckets;
      INSERT INTO log_time_rowid_buckets SELECT ${bucketSql('timestamp', 60000)},MIN(rowid),MAX(rowid),COUNT(*) FROM logs GROUP BY 1;
      UPDATE log_rollup_state SET rowid_bounds_valid=1;`);
    return true;
  });
}

export interface ReportSegment {
  kind: 'raw' | 'rollup';
  start: number;
  end: number;
}

/** Inclusive milliseconds. Caller holds the same snapshot through final row iteration. */
export function reportSegments(
  storage: LogStorageService,
  filters: { startTime?: Date; endTime?: Date },
  supported = true,
): ReportSegment[] {
  const db = storage.getSqliteClient();
  const start = filters.startTime?.getTime() ?? -8640000000000000;
  const end = filters.endTime?.getTime() ?? 8640000000000000;
  if (start > end) return [];
  const width = 900000;
  const first = Math.ceil(start / width) * width;
  if (storage.hasSharedMetrics()) {
    if (!storage.canReadRollups()) throw new Error('Shared metrics are unavailable');
    // Head coverage is local; the shared fold survives rotation and eviction.
    const after = filters.endTime ? bucketStart(end + 1, 15) : end + 1;
    if (!supported || first >= after) return [{ kind: 'raw', start, end }];
    const result: ReportSegment[] = [];
    if (start < first) result.push({ kind: 'raw', start, end: first - 1 });
    result.push({ kind: 'rollup', start: first, end: after - 1 });
    if (after <= end) result.push({ kind: 'raw', start: after, end });
    return result;
  }
  const last = end - width + 1;
  if (!supported || first > last || !storage.canReadRollups() || !probeRollups(db))
    return [{ kind: 'raw', start, end }];
  const segments: ReportSegment[] = [];
  let cursor = start;
  const covered = db.prepare(
    `SELECT bucket_start FROM log_rollup_coverage WHERE granularity=15 AND bucket_start BETWEEN ? AND ? AND complete=1 AND dirty=0 AND fold_version=? ORDER BY bucket_start`,
  );
  for (const row of covered.iterate(first, last, FOLD_VERSION)) {
    checkQueryAbort(db);
    const bucket = Number(row.bucket_start);
    if (bucket > cursor) segments.push({ kind: 'raw', start: cursor, end: bucket - 1 });
    cursor = bucket + width;
    const previous = segments.at(-1);
    if (previous?.kind === 'rollup') previous.end = cursor - 1;
    else segments.push({ kind: 'rollup', start: bucket, end: cursor - 1 });
  }
  if (cursor <= end) segments.push({ kind: 'raw', start: cursor, end });
  return segments;
}

// Late arrivals can put the same bucket in multiple files. Check entire touched
// buckets against the permanent fold before trusting a narrower raw slice.
export function assertRawCoverage(
  storage: LogStorageService,
  readers: readonly LogStorageService[],
  segments: readonly ReportSegment[],
) {
  const db = storage.getSqliteClient();
  for (const { kind, start, end } of segments) {
    if (kind !== 'raw') continue;
    checkQueryAbort(db);
    const first = bucketStart(start, 15);
    const after = bucketStart(end, 15) + 900000;
    const expected =
      db
        .prepare('SELECT SUM(records) AS n FROM metrics.log_stats_15m WHERE bucket_start >= ? AND bucket_start < ?')
        .get(first, after)?.n ?? 0;
    let available = 0;
    for (const reader of readers) {
      checkQueryAbort(db);
      const row = reader
        .getSqliteClient()
        .prepare('SELECT SUM(row_count) AS n FROM log_time_rowid_buckets WHERE bucket_start >= ? AND bucket_start < ?')
        .get(first, after);
      available += Number(row?.n ?? 0);
    }
    if (available !== Number(expected)) throw new Error('Incomplete raw history for requested metrics range');
  }
}
