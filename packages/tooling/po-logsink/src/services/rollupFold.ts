import type { Log } from '../models/schema.js';
import { metricDeltas } from './LogMetricsService.js';
import { bucketStart, FOLD_VERSION } from './LogRollupService.js';
import type { SqliteDatabase } from './LogStorageService.js';
import { usageDeltas } from './LogUsageService.js';

const aggregates = ['log_stats_15m', 'log_metrics_15m', 'log_tool_samples_15m', 'log_usage_15m'] as const;
const minute = 'log_time_rowid_buckets';
function tables(minutes: 1 | 15) {
  return minutes === 1 ? [minute] : aggregates;
}
type Delta = {
  table: (typeof aggregates)[number] | typeof minute;
  keys: Record<string, string | number>;
  counters: Record<string, number>;
};

function classify(log: Log): Delta[] {
  return [
    {
      table: 'log_stats_15m',
      keys: {
        session_id: '',
        service: log.service,
        signal_type: log.signalType ?? 'log',
        level: log.level,
        dims_key: '[]',
      },
      counters: { records: 1 },
    },
    ...metricDeltas(log),
    ...usageDeltas(log),
  ];
}

function combine(name: string, a: number, b: number) {
  if (name === 'first_ms' || name === 'min_rowid') return Math.min(a, b);
  if (name === 'last_ms' || name.startsWith('max_')) return Math.max(a, b);
  return name === 'failure_flags' ? a | b : a + b;
}
function update(name: string) {
  const incoming = `excluded.${name}`;
  if (name === 'first_rowid')
    return `CASE WHEN (excluded.first_ms,excluded.first_rowid)<(first_ms,first_rowid) THEN excluded.first_rowid ELSE first_rowid END`;
  if (name === 'last_rowid')
    return `CASE WHEN (excluded.last_ms,excluded.last_rowid)>(last_ms,last_rowid) THEN excluded.last_rowid ELSE last_rowid END`;
  if (name === 'first_ms' || name === 'min_rowid') return `MIN(${name},${incoming})`;
  if (name === 'last_ms' || name.startsWith('max_')) return `MAX(${name},${incoming})`;
  return `${name}${name === 'failure_flags' ? '|' : '+'}${incoming}`;
}

// Column names come exclusively from the fixed classifiers, never from log metadata.
function flush(db: SqliteDatabase, rows: Iterable<Delta>) {
  // Group equal shapes so one prepared SQLite call binds a small batch of keys.
  // A zero additive counter is the column default and is a no-op on conflict.
  const groups = new Map<
    string,
    { table: string; columns: string[]; updates: string[]; values: (string | number)[] }
  >();
  for (const { table, keys, counters } of rows) {
    const updates = Object.keys(counters).filter(
      (name) =>
        table !== 'log_metrics_15m' ||
        counters[name] !== 0 ||
        name === 'first_ms' ||
        name === 'last_ms' ||
        name === 'first_rowid' ||
        name === 'last_rowid',
    );
    const signature = table + ':' + updates.join(',');
    let group = groups.get(signature);
    if (!group) {
      group = { table, columns: [...Object.keys(keys), ...updates], updates, values: [] };
      groups.set(signature, group);
    }
    group.values.push(...Object.values(keys));
    for (const name of updates) group.values.push(counters[name]);
  }
  for (const { table, columns, updates, values } of groups.values()) {
    const assignments = updates.map((name) => `${name}=${update(name)}`);
    // Session identity is a first-value metric, never a grouping dimension.
    if (table === 'log_metrics_15m')
      assignments.push(
        'session_id=CASE WHEN (excluded.first_ms,excluded.first_rowid)<(first_ms,first_rowid) THEN excluded.session_id ELSE session_id END',
      );
    const tuple = `(${columns.map(() => '?').join(',')})`;
    const width = columns.length;
    const size = 16 * width;
    let statement;
    for (let i = 0; i < values.length; i += size) {
      const batch = values.slice(i, i + size);
      if (!statement || batch.length < size) {
        const placeholders = Array<string>(batch.length / width)
          .fill(tuple)
          .join(',');
        statement = db.prepare(
          `INSERT INTO ${table} (${columns.join(',')}) VALUES ${placeholders} ON CONFLICT DO UPDATE SET ${assignments.join(',')}`,
        );
      }
      statement.run(...batch);
    }
  }
}

function remove(db: SqliteDatabase, minutes: 1 | 15, start: number) {
  for (const table of tables(minutes)) db.prepare(`DELETE FROM ${table} WHERE bucket_start=?`).run(start);
}
function clean(db: SqliteDatabase, minutes: 1 | 15, start: number) {
  db.prepare(
    `INSERT INTO log_rollup_coverage(granularity,bucket_start,fold_version,complete,dirty) VALUES(?,?,?,1,0) ON CONFLICT DO UPDATE SET complete=1,dirty=0,fold_version=excluded.fold_version`,
  ).run(minutes, start, FOLD_VERSION);
}
export class RollupBatch {
  // Reuse classification for repeated plain events within this batch only.
  // Never cache payload-bearing events or include the session ID in the cache key.
  private plain = new Map<string, Delta[]>();
  private events(log: Log) {
    if (
      log.metadata ||
      log.message.length > 128 ||
      log.sessionId === '' ||
      [
        log.workflowRunId,
        log.workflowRunKey,
        log.workflowName,
        log.workflowId,
        log.workflowWorkspace,
        log.agentName,
        log.jobId,
        log.jobName,
        log.stepName,
        log.phase,
        log.parentSessionId,
        log.errorType,
      ].some((v) => v != null)
    )
      return classify(log);
    const key = JSON.stringify([log.service, log.signalType, log.level, log.message]);
    const existing = this.plain.get(key);
    if (existing) return existing;
    const items = classify(log);
    if (items.length === 2 && this.plain.size < 128) this.plain.set(key, items);
    return items;
  }
  private rows = new Map<string, Delta>();
  private eligible: [1 | 15, number][] = [];
  // Called under the write lock, before INSERT triggers invalidate existing coverage.
  prepare(db: SqliteDatabase, logs: Log[], shared = false) {
    const status = db.prepare('SELECT * FROM log_rollup_coverage WHERE granularity=? AND bucket_start=?');
    const occupied = db.prepare(
      'SELECT 1 FROM logs INDEXED BY logs_timestamp_idx WHERE timestamp>=? AND timestamp<? LIMIT 1',
    );
    for (const minutes of [1, 15] as const) {
      for (const start of new Set(logs.map((l) => bucketStart(l.timestamp.getTime(), minutes)))) {
        const row = status.get(minutes, start);
        if (!(row?.complete === 1 && row.dirty === 0 && row.fold_version === FOLD_VERSION)) {
          if (occupied.get(start, start + minutes * 60000)) continue;
          if (!shared || minutes === 1) remove(db, minutes, start);
        }
        this.eligible.push([minutes, start]);
      }
    }
  }
  add(log: Log, rowid: number, minutes: 1 | 15) {
    const timestamp = log.timestamp.getTime();
    const bucket_start = bucketStart(timestamp, minutes);
    const items: Delta[] =
      minutes === 1
        ? [{ table: minute, keys: {}, counters: { min_rowid: rowid, max_rowid: rowid, row_count: 1 } }]
        : this.events(log);
    for (const item of items) {
      const keys: Delta['keys'] = { bucket_start, ...item.keys };
      const metric = item.table === 'log_metrics_15m';
      if (metric) keys.has_session = Number(!!log.sessionId);
      // Session filters and grouping use raw rows. Identical tool samples
      // need only their weight, not session membership.
      if (metric || item.table === 'log_tool_samples_15m') keys.session_id = '';
      const id = item.table + JSON.stringify(keys);
      if (metric) keys.session_id = log.sessionId ?? '';
      const current = this.rows.get(id)?.counters;
      const timed = item.table !== minute && item.table !== 'log_tool_samples_15m';
      if (!current) {
        const counters = { ...item.counters };
        if (timed) {
          counters.first_ms = timestamp;
          counters.last_ms = timestamp;
        }
        if (item.table === 'log_metrics_15m') {
          counters.first_rowid = rowid;
          counters.last_rowid = rowid;
        }
        this.rows.set(id, { table: item.table, keys, counters });
        continue;
      }
      if (timed) {
        if (item.table === 'log_metrics_15m') {
          if (timestamp < current.first_ms || (timestamp === current.first_ms && rowid < current.first_rowid)) {
            current.first_rowid = rowid;
            this.rows.get(id)!.keys.session_id = keys.session_id;
          }
          if (timestamp > current.last_ms || (timestamp === current.last_ms && rowid > current.last_rowid))
            current.last_rowid = rowid;
        }
        current.first_ms = Math.min(current.first_ms, timestamp);
        current.last_ms = Math.max(current.last_ms, timestamp);
      }
      for (const key in item.counters) {
        const value = item.counters[key];
        if (value !== 0 || item.table !== 'log_metrics_15m') current[key] = combine(key, current[key] ?? 0, value);
      }
    }
  }
  // Pre-fold against insertion ordinals outside the write lock. SQLite assigns
  // monotonically increasing rowids to these plain inserts; bind the observed IDs
  // rather than assuming a contiguous sequence or a particular starting rowid.
  bindRowids(ids: number[], offset?: number) {
    for (const { table, counters } of this.rows.values()) {
      if (table === minute) {
        counters.min_rowid = ids[counters.min_rowid];
        counters.max_rowid = ids[counters.max_rowid];
      }
      if (table === 'log_metrics_15m') {
        counters.first_rowid = offset === undefined ? ids[counters.first_rowid] : offset + counters.first_rowid + 1;
        counters.last_rowid = offset === undefined ? ids[counters.last_rowid] : offset + counters.last_rowid + 1;
      }
    }
  }
  commit(db: SqliteDatabase) {
    flush(db, this.rows.values());
    for (const [minutes, start] of this.eligible) clean(db, minutes, start);
  }
  replace(db: SqliteDatabase, minutes: 1 | 15, start: number) {
    remove(db, minutes, start);
    flush(db, this.rows.values());
    if (this.rows.size) clean(db, minutes, start);
    else db.prepare('DELETE FROM log_rollup_coverage WHERE granularity=? AND bucket_start=?').run(minutes, start);
  }
}

export function pruneRollups(
  db: SqliteDatabase,
  cutoff: number | undefined,
  decode: (row: Record<string, unknown>) => Log,
) {
  if (cutoff === undefined) {
    for (const table of [...aggregates, minute, 'log_rollup_coverage']) db.exec(`DELETE FROM ${table}`);
    db.exec(
      'UPDATE log_rollup_state SET backfill_complete=1,backfill_1m_before_ms=NULL,backfill_15m_before_ms=NULL,rowid_bounds_valid=1',
    );
    return;
  }
  for (const minutes of [1, 15] as const) {
    const start = bucketStart(cutoff, minutes);
    for (const table of tables(minutes)) db.prepare(`DELETE FROM ${table} WHERE bucket_start<?`).run(start);
    db.prepare('DELETE FROM log_rollup_coverage WHERE granularity=? AND bucket_start<?').run(minutes, start);
    const batch = new RollupBatch();
    for (const row of db
      .prepare('SELECT rowid,* FROM logs INDEXED BY logs_timestamp_idx WHERE timestamp>=? AND timestamp<?')
      .iterate(start, start + minutes * 60000))
      batch.add(decode(row), Number(row.rowid), minutes);
    batch.replace(db, minutes, start);
  }
}
