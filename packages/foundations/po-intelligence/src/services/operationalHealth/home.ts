import {
  PO_POSITIONS_CONTRACT,
  type PoPositionsService,
  type HomeProjection,
  type PoHubChannel,
  type PoHubSessionScope,
} from '@agimon-ai/po-core/hubChannel';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import { sha256Hex } from '../authority';
import { OBJECTIVE_BOOK_CONTRACT } from '../objectiveBook/open';
import type { ObjectiveBookReader } from '../objectiveBook/type';

const unavailable: HomeProjection = { coverage: 'unavailable', entities: [] };

/** Only project the holder's own measurements. Rollups can include other sessions. */
async function health(book: ObjectiveBookReader, position: string, sessionId: string) {
  const owner = { ownerType: 'position' as const, ownerId: position };
  const objectives = (await book.list(owner)).filter((o) => !o.retired);
  const entities: HomeProjection['entities'][number][] = [];
  let partial = objectives.length > 50;
  const now = Date.now();
  let expires = Infinity;
  for (const objective of objectives.slice(0, 50)) {
    const { key } = objective;
    if (key.ownerType !== 'position' || key.ownerId !== position || objective.numberSource !== 'own') {
      partial = true;
      continue;
    }
    const status = await book.status(key, now);
    if (status.objective.revision !== objective.revision || status.objective.retired)
      return { projection: unavailable, expires: 0 };
    const due = status.period.end;
    if (due > now) expires = Math.min(expires, due);
    const missing = status.state !== 'known';
    if (missing) partial = true;
    if (!missing && (status.met || (due > now && status.movement !== 'falling'))) continue;
    entities.push({
      id: sha256Hex(JSON.stringify([position, key.objectiveId])),
      sessionId,
      kind: 'failure',
      title: 'Objective at risk',
      detail: missing
        ? 'No verified measurement. Check the objective evidence.'
        : due <= now
          ? 'The deadline passed without reaching the target.'
          : 'Progress is falling short of the target.',
      updatedAt: new Date(status.lastProvenAt ?? objective.createdAt).toISOString(),
    });
  }
  return { projection: { coverage: partial ? ('partial' as const) : ('ready' as const), entities }, expires };
}

export function healthChannel(scope: PoServerScopeService): PoHubChannel {
  return {
    frameType: 'operational-health',
    lifecycle: 'hub',
    start(host) {
      let book: ObjectiveBookReader | undefined;
      let chart: PoPositionsService | undefined;
      let closed = false;
      const cache = new Map<
        string,
        { stamp: string; projection: HomeProjection; timer?: ReturnType<typeof setTimeout> }
      >();
      function remove(id: string) {
        clearTimeout(cache.get(id)?.timer);
        cache.delete(id);
      }
      function authority({ sessionId, workspaceId }: PoHubSessionScope) {
        const check = chart?.verifyCaller({ sessionId, main: true });
        if (!workspaceId || !check?.ok) return;
        const seat = check.position;
        if (!seat.tenureOpen || seat.workspaceId !== workspaceId || seat.holderSessionId !== sessionId) return;
        return { id: seat.id, stamp: JSON.stringify([workspaceId, seat.id, seat.tenure, seat.revision]) };
      }
      function refresh(session: PoHubSessionScope) {
        const { sessionId } = session;
        remove(sessionId);
        if (closed) return;
        const seat = authority(session);
        if (!seat || !book) {
          host.publish(sessionId, {});
          return;
        }
        const entry: { stamp: string; projection: HomeProjection; timer?: ReturnType<typeof setTimeout> } = {
          stamp: seat.stamp,
          projection: unavailable,
        };
        cache.set(sessionId, entry);
        void health(book, seat.id, sessionId)
          .catch(() => ({ projection: unavailable, expires: 0 }))
          .then(({ projection, expires }) => {
            if (cache.get(sessionId) !== entry || authority(session)?.stamp !== seat.stamp) return;
            entry.projection = projection;
            if (Number.isFinite(expires))
              entry.timer = setTimeout(
                () => refresh(session),
                Math.min(2147483647, expires === 0 ? 60000 : Math.max(1, expires - Date.now())),
              );
            host.publish(sessionId, {});
          });
      }
      function update() {
        if (!closed) for (const session of host.sessions()) refresh(session);
      }
      const stopBook = scope.follow(OBJECTIVE_BOOK_CONTRACT, (current) => {
        book = current;
        const stop = current.onChanged(update);
        update();
        return () => {
          stop();
          book = undefined;
          update();
        };
      });
      const stopChart = scope.follow(PO_POSITIONS_CONTRACT, (current) => {
        chart = current;
        const stop = current.onChanged(update);
        update();
        return () => {
          stop();
          chart = undefined;
          update();
        };
      });
      return {
        payloadFor: () => undefined,
        homeFor(session) {
          const entry = cache.get(session.sessionId);
          if (!entry || entry.stamp !== authority(session)?.stamp) return unavailable;
          return entry.projection;
        },
        sessionAdded: refresh,
        sessionRemoved: remove,
        // po-assistant-terminology: ignore - po-core hub session event field
        sessionBotChanged: refresh,
        close() {
          closed = true;
          stopBook();
          stopChart();
          for (const id of cache.keys()) remove(id);
        },
      };
    },
  };
}
