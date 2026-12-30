import { type LogQueryInputs, normalizeLogSearch } from '../api/queryContracts.js';
import type { Log } from '../models/schema.js';
import type { QueryFilters } from '../types/log.types.js';
import { LogQueryService } from './LogQueryService.js';
import { LogSearchService } from './LogSearchService.js';
import type { LogStorageService } from './LogStorageService.js';
import { checkQueryAbort } from './queryCancellation.js';

/** Merge by event time, then shard generation, then the service's local rowid order. */
export async function searchShards(
  newestFirst: readonly LogStorageService[],
  input: LogQueryInputs['search'] & { startTime: string; endTime: string },
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (!input.startTime || !input.endTime) throw new RangeError('Historical search requires startTime and endTime.');
  const {
    query,
    mode: _mode,
    order,
    offset,
    limit,
    startTime,
    endTime,
    includeTotal,
    ...scope
  } = normalizeLogSearch(input);
  if (order === 'relevance') throw new RangeError('Shard search requires chronological order.');
  const filters = { ...scope, startTime: new Date(startTime), endTime: new Date(endTime) } as QueryFilters;
  const direction = order;
  let total = 0;
  // Keep one bounded page per shard even when the global offset exceeds the service page cap.
  async function read(storage: LogStorageService, localOffset: number) {
    signal?.throwIfAborted();
    checkQueryAbort(storage.getSqliteClient());
    const options = {
      ...filters,
      order: direction,
      offset: localOffset,
      limit: Math.min(1000, offset + limit - localOffset),
      includeTotal: includeTotal && localOffset === 0,
    } as const;
    const page = query
      ? await new LogSearchService(storage).searchLogsPaginated(query, options)
      : await new LogQueryService(storage).queryLogs(options);
    signal?.throwIfAborted();
    total += page.total ?? 0;
    return { storage, rows: 'logs' in page ? page.logs : page.results, index: 0, next: page.pagination.nextOffset };
  }

  // First equal head wins. Reverse generation precedence along with local rowid for ascending reads.
  const cursors: Awaited<ReturnType<typeof read>>[] = [];
  for (const storage of order === 'desc' ? newestFirst : [...newestFirst].reverse())
    cursors.push(await read(storage, 0));
  const results: Log[] = [];
  let consumed = 0;
  while (results.length < limit) {
    let winner = -1;
    let best: Log | undefined;
    for (const [i, cursor] of cursors.entries()) {
      const row = cursor.rows[cursor.index];
      if (row && (!best || (order === 'asc' ? row.timestamp < best.timestamp : row.timestamp > best.timestamp))) {
        winner = i;
        best = row;
      }
    }
    if (!best) break;
    const cursor = cursors[winner];
    checkQueryAbort(cursor.storage.getSqliteClient());
    if (consumed++ >= offset) results.push(best);
    cursor.index++;
    if (cursor.index === cursor.rows.length && cursor.next !== null && results.length < limit) {
      cursors[winner] = await read(cursor.storage, cursor.next);
    }
  }
  const hasMore = cursors.some((c) => c.index < c.rows.length || c.next !== null);
  return {
    mode: query ? ('fts' as const) : ('filter' as const),
    results,
    count: results.length,
    ...(includeTotal ? { total } : {}),
    window: { startTime, endTime },
    pagination: { offset, limit, hasMore, nextOffset: hasMore ? offset + limit : null },
    truncated: hasMore || consumed > results.length,
  };
}
