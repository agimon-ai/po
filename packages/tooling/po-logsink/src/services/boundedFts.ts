import type { normalizeLogSearch } from '../api/queryContracts.js';
import { bucketStart, FOLD_VERSION } from './LogRollupService.js';
import type { SqliteDatabase } from './LogStorageService.js';
import { checkQueryAbort, isFtsStopBound, setFtsBounds } from './queryCancellation.js';

type Options = ReturnType<typeof normalizeLogSearch>;
type Candidate = { idRow: number; timestamp: number; score: number };
const widths = [1, 5, 15, 60, 240, 1440];

// Worst-first heap: a late arrival can replace the last qualifying event in O(log k).
function retain(heap: Candidate[], row: Candidate, capacity: number, compare: (a: Candidate, b: Candidate) => number) {
  if (heap.length < capacity) {
    let i = heap.length;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (compare(heap[parent], row) >= 0) break;
      heap[i] = heap[parent];
      i = parent;
    }
    heap[i] = row;
  } else if (capacity && compare(row, heap[0]) < 0) {
    let i = 0;
    while (2 * i + 1 < capacity) {
      let child = 2 * i + 1;
      if (child + 1 < capacity && compare(heap[child + 1], heap[child]) > 0) child++;
      if (compare(row, heap[child]) >= 0) break;
      heap[i] = heap[child];
      i = child;
    }
    heap[i] = row;
  }
}

function envelopes(db: SqliteDatabase, options: Options, readBuckets: boolean) {
  const services = options.service ? [options.service].flat() : [];
  const scope = [];
  if (options.sessionId) scope.push('session_id=?');
  if (services.length) scope.push('service IN (' + services.map(() => '?').join(',') + ')');
  const args = options.sessionId ? [options.sessionId, ...services] : services;
  // Exact scope bounds already lie inside the minute envelope. Skip FTS entirely for empty scopes.
  const raw =
    db.prepare(`SELECT MIN(rowid) lo, MAX(rowid) hi FROM logs ${scope.length ? '' : 'INDEXED BY logs_timestamp_idx'}
    WHERE timestamp>=? AND timestamp<=? AND po_check_abort()=1 ${scope.map((s) => ' AND ' + s).join('')}`);
  const covered =
    !scope.length &&
    readBuckets &&
    db.prepare('SELECT rowid_bounds_valid FROM log_rollup_state').get()?.rowid_bounds_valid === 1
      ? db.prepare(`SELECT b.min_rowid lo, b.max_rowid hi
    FROM log_rollup_coverage c LEFT JOIN log_time_rowid_buckets b USING(bucket_start)
    WHERE c.granularity=1 AND c.bucket_start BETWEEN ? AND ? AND c.complete=1 AND c.dirty=0 AND c.fold_version=?`)
      : null;
  return (start: number, end: number) => {
    if (covered) {
      const first = bucketStart(start, 1),
        last = bucketStart(end, 1);
      // Unique minute keys: every minute must have clean coverage, including empty minutes.
      const minutes = covered.all(first, last, FOLD_VERSION);
      if (minutes.length === (last - first) / 60000 + 1) {
        let lo = Infinity,
          hi = -Infinity;
        for (const row of minutes) {
          if (typeof row.lo === 'number' && typeof row.hi === 'number') {
            lo = Math.min(lo, row.lo);
            hi = Math.max(hi, row.hi);
          }
        }
        return lo <= hi ? { lo, hi } : undefined;
      }
    }
    return raw.get(start, end, ...args);
  };
}

export function boundedFts(
  db: SqliteDatabase,
  options: Options,
  readBuckets: boolean,
  predicates: string,
  params: (string | number)[],
) {
  const asc = options.order === 'asc',
    relevance = options.order === 'relevance';
  const compare = (a: Candidate, b: Candidate) =>
    a.score - b.score || (asc || relevance ? 1 : -1) * (a.timestamp - b.timestamp || a.idRow - b.idRow);
  const boundsFor = envelopes(db, options, readBuckets);
  const sql = `SELECT logs.rowid AS idRow, logs.timestamp, ${relevance ? 'logs_search.rank' : '0'} AS score
    FROM logs_search CROSS JOIN logs ON logs.rowid=logs_search.rowid
    WHERE logs_search MATCH ? AND logs_search.rowid ${asc ? '>=' : '<='} CAST(? AS INTEGER) AND po_fts_step(logs_search.rowid)=1
      AND logs.timestamp>=? AND logs.timestamp<=? ${predicates}
    ORDER BY logs_search.rowid ${asc ? 'ASC' : 'DESC'}`;
  let statement: ReturnType<SqliteDatabase['prepare']> | undefined;
  let left = Date.parse(options.startTime),
    right = Date.parse(options.endTime),
    width = 0,
    total = 0;
  const target = options.offset + options.limit + 1;
  const selected: Candidate[] = [];
  // Relevance compares every match in the effective window, never just the first chronological page.
  const ranked: Candidate[] = [];
  const [query, ...filters] = params;
  while (left <= right) {
    checkQueryAbort(db);
    const span = widths[width] * 60000;
    const start = asc ? left : Math.max(left, bucketStart(right, 1) + 60000 - span);
    const end = asc ? Math.min(right, bucketStart(left, 1) + span - 1) : right;
    if (asc) left = end + 1;
    else right = start - 1;
    const bounds = boundsFor(start, end);
    const before = total;
    const heap = relevance ? ranked : [];
    if (bounds && typeof bounds.lo === 'number' && typeof bounds.hi === 'number') {
      statement ??= db.prepare(sql);
      setFtsBounds(db, bounds.lo, bounds.hi);
      try {
        const iter = statement.iterate(query, asc ? bounds.lo : bounds.hi, start, end, ...filters);
        try {
          for (const row of iter) {
            total++;
            retain(heap, row as Candidate, target - selected.length, compare);
          }
        } finally {
          iter.return?.();
        }
      } catch (error) {
        if (!isFtsStopBound(error)) throw error;
      } finally {
        setFtsBounds(db);
      }
    }
    if (!relevance && heap.length) for (const row of heap.sort(compare)) selected.push(row);
    if (selected.length >= target && !options.includeTotal) break;
    width = total - before < options.limit ? Math.min(width + 1, widths.length - 1) : 0;
  }
  checkQueryAbort(db);
  return { total, page: (relevance ? ranked.sort(compare) : selected).slice(options.offset, target - 1) };
}
