import { PO_POSITIONS_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import {
  createOperationalGraphSources,
  operationalQuery,
  PO_OPERATIONAL_GRAPH_SOURCE_CONTRACT,
  type IntelligenceAuthorityContext,
  type PoOperationalGraphService,
  type PoOperationalGraphSourcesService,
} from '@agimon-ai/po-core/intelligence';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import { usePoDb } from '@agimon-ai/po-db';

import { OBJECTIVE_BOOK_CONTRACT } from '../objectiveBook/open';
import { publish } from '../operationalGraphStore';
import { owners, unavailable } from '../operationalHealth';
import { reconcile } from '../operationalReconciliation';
import { objectiveSources } from '../operationalSources';
import { visibility } from '../operationalVisibility';

export async function openGraph(scope: PoServerScopeService, onNotice: (message: string) => void) {
  const sources = createOperationalGraphSources();
  let db: ScopedPoDbNamespace | undefined;
  const stop = usePoDb(scope, {
    onUnavailable: () => onNotice('Operational graph storage unavailable.'),
    async onBind(connection) {
      db = connection;
      return async () => {
        if (db === connection) db = undefined;
      };
    },
  });
  const service = { register: sources.register };
  hosts.set(service, { sources, connection: () => db });
  const release = await scope.provide(PO_OPERATIONAL_GRAPH_SOURCE_CONTRACT, service);
  return async () => {
    hosts.delete(service);
    stop();
    await release();
  };
}

const hosts = new WeakMap<
  PoOperationalGraphSourcesService,
  { sources: ReturnType<typeof createOperationalGraphSources>; connection: () => ScopedPoDbNamespace | undefined }
>();
/** Borrow the current projection without querying providers or triggering publication. */
export function graphConnection(scope: PoServerScopeService) {
  const service = scope.resolve(PO_OPERATIONAL_GRAPH_SOURCE_CONTRACT);
  return service && hosts.get(service)?.connection();
}
export function sessionGraph(
  scope: PoServerScopeService,
  resolve: () => IntelligenceAuthorityContext | undefined,
): PoOperationalGraphService {
  // Bound continuation metadata per session; never cache records or reuse prior signals.
  const cursors = new Map<string, { offset: number; digest: string; valid: () => boolean }>();
  return {
    async query({ limit, cursor }, signal) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new RangeError('Invalid graph page');
      const denied = { coverage: owners.map((id) => unavailable(id).coverage), records: [] };
      const continuation = cursor === undefined ? undefined : cursors.get(cursor);
      if (cursor !== undefined && !continuation?.valid()) {
        cursors.delete(cursor);
        return denied;
      }
      const offset = continuation?.offset ?? 0;
      const access = visibility(resolve, () => scope.resolve(PO_POSITIONS_CONTRACT));
      const service = scope.resolve(PO_OPERATIONAL_GRAPH_SOURCE_CONTRACT);
      const host = service && hosts.get(service);
      const db = host?.connection();
      if (!access || !db || !host) return denied;
      const valid = () =>
        host.connection() === db && scope.resolve(PO_OPERATIONAL_GRAPH_SOURCE_CONTRACT) === service && access.current();
      const current = () => !signal.aborted && valid() && (continuation?.valid() ?? true);
      const book = scope.resolve(OBJECTIVE_BOOK_CONTRACT);
      const objective = book && objectiveSources.get(book);
      const pages = await Promise.all(
        owners.map(async (id) => {
          try {
            return await reconcile(
              id,
              access.partition,
              (req) =>
                id === 'po-intelligence' && objective
                  ? objective(req)
                  : (scope.ask(operationalQuery(id), req) ?? host.sources.read(id, req, signal)),
              signal,
            );
          } catch {
            signal.throwIfAborted();
            return unavailable(id);
          }
        }),
      );
      if (!current()) return denied;
      try {
        // Equivalent rebuilds advance the DB generation, but not the canonical snapshot.
        const bytes = new TextEncoder().encode(JSON.stringify(pages));
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).join(',');
        if (!current() || (continuation && continuation.digest !== digest)) return denied;
        const all = await publish(db, access.partition, pages, current);
        if (!current()) return denied;
        let nextCursor: string | undefined;
        if (offset + limit < all.length) {
          nextCursor = crypto.randomUUID();
          if (cursors.size >= 128) cursors.delete(cursors.keys().next().value!);
          cursors.set(nextCursor, { offset: offset + limit, digest, valid });
        }
        return {
          coverage: pages.map((page) => page.coverage),
          records: all.slice(offset, offset + limit),
          ...(nextCursor ? { nextCursor } : {}),
        };
      } catch {
        signal.throwIfAborted();
        return denied;
      }
    },
  };
}
