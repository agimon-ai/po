import type {
  AuditEntry,
  AuditHistoryPage,
  AuditResourceRef,
  AuditStoreMutation,
  AuditStoreQuery,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import type { RunBatch } from './batch';

const TTL_MS = 60_000;
const MAX_MUTATIONS = 512;
const MAX_PER_RESOURCE = 10;
const MAX_LOADS = 64;

function key(partition: string, { kind, scope, id }: AuditResourceRef): string {
  // Length prefixes keep arbitrary separators in resource fields unambiguous.
  return `${partition.length}:${partition}${kind.length}:${kind}${scope.length}:${scope}${id}`;
}

/** Cache canonical rows, never caller access or contact decisions. Empty windows also consume one slot. */
export function createRecentCache(fork?: RunBatch) {
  const expiry = new Map<string, { expires: number; resource: string }>();
  const windows = new Map<string, Map<string, AuditEntry | null>>();
  const pending = new Map<string, Promise<void>>();
  let wake: AbortController | undefined;

  function prune(now: number, reserve = 0) {
    for (const [id, item] of expiry) {
      if (item.expires > now && expiry.size + reserve <= MAX_MUTATIONS) break;
      expiry.delete(id);
      const window = windows.get(item.resource);
      window?.delete(id);
      if (!window?.size) windows.delete(item.resource);
    }
  }

  // One scoped wake for the cache, not one timer per file. Stop when empty.
  function scheduleExpiry() {
    if (!fork || wake || !expiry.size) return;
    const controller = new AbortController();
    wake = controller;
    fork(
      Effect.sleep(TTL_MS).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (wake !== controller) return;
            wake = undefined;
            prune(Date.now());
            scheduleExpiry();
          }),
        ),
      ),
      { signal: controller.signal },
    );
  }

  function put(resource: string, id: string, entry: AuditEntry | null, now: number) {
    // Refilled rows can reuse IDs after a move. Keep expiry in insertion order.
    expiry.delete(id);
    prune(now, 1);
    const entries = windows.get(resource) ?? new Map<string, AuditEntry | null>();
    if (entries.size >= MAX_PER_RESOURCE) entries.delete(entries.keys().next().value!);
    entries.set(id, entry);
    windows.set(resource, entries);
    expiry.set(id, { expires: now + TTL_MS, resource });
    scheduleExpiry();
  }

  function reset(resource: string) {
    pending.delete(resource);
    // Keep deduplication keys until expiry, including across lifecycle boundaries.
    windows.delete(resource);
  }

  function record(input: AuditStoreMutation) {
    const { partition, mutationKey, previousResource, ...entry } = input;
    const resource = key(partition, entry.resource);
    const id = `write:${entry.action}:${mutationKey.length}:${mutationKey}${resource}`;
    const now = Date.now();
    if ((expiry.get(id)?.expires ?? 0) > now) return;
    pending.delete(resource);
    if (entry.action === 'move' && previousResource) {
      const source = key(partition, previousResource);
      reset(source);
      // A moved-away file must not immediately reload its old editor list.
      put(source, `moved:${source}`, null, now);
    }
    if (['create', 'move', 'delete', 'copy'].includes(entry.action)) reset(resource);
    // The batch writer supplies a validated, detached mutation. Clone only on read.
    put(resource, id, entry, now);
  }

  // Both ingestion paths strip previousResource. Only actor and resource are nested references.
  function detach(entry: AuditEntry): AuditEntry {
    return { ...entry, resource: { ...entry.resource }, actor: { ...entry.actor } };
  }

  function readWindow(window: Map<string, AuditEntry | null>, limit: number): AuditHistoryPage {
    const rows = [...window.values()];
    const entries: AuditEntry[] = [];
    for (let i = rows.length - 1; i >= 0 && entries.length < limit; i--) {
      const row = rows[i];
      if (row) entries.push(detach(row));
    }
    return { entries };
  }

  function recent(query: AuditStoreQuery): AuditHistoryPage {
    if (query.cursor !== undefined) return { entries: [] };
    prune(Date.now());
    const window = windows.get(key(query.partition, query.resource));
    return window ? readWindow(window, query.limit) : { entries: [] };
  }

  async function lookup(
    query: AuditStoreQuery,
    load: (query: AuditStoreQuery) => Promise<AuditHistoryPage>,
  ): Promise<AuditHistoryPage> {
    if (query.cursor !== undefined || query.limit <= 0) return { entries: [] };
    const resource = key(query.partition, query.resource);
    prune(Date.now());
    const hit = windows.get(resource);
    if (hit) return readWindow(hit, query.limit);
    let request = pending.get(resource);
    if (!request) {
      if (pending.size >= MAX_LOADS) return { entries: [], degraded: true };
      request = load({ ...query, limit: MAX_PER_RESOURCE })
        .then((page) => {
          // Purge, move or a newer local write wins over a slow database result.
          if (pending.get(resource) !== request || page.degraded) return;
          const rows: AuditEntry[] = [];
          for (const row of page.entries.slice(0, MAX_PER_RESOURCE)) {
            if (key(query.partition, row.resource) !== resource) return;
            const { previousResource: _previous, ...entry } = row;
            rows.push(entry);
            if (['create', 'copy', 'move', 'delete'].includes(entry.action)) break;
          }
          const now = Date.now();
          const token = `load:${resource.length}:${resource}`;
          if (!rows.length) put(resource, token, null, now);
          for (const entry of rows.reverse()) put(resource, `${token}:${entry.entryId}`, detach(entry), now);
        })
        .finally(() => {
          if (pending.get(resource) === request) pending.delete(resource);
        });
      pending.set(resource, request);
    }
    await request;
    return recent(query);
  }
  return {
    record,
    recent,
    lookup,
    invalidate() {
      wake?.abort();
      wake = undefined;
      pending.clear();
      windows.clear();
      expiry.clear();
    },
  };
}
