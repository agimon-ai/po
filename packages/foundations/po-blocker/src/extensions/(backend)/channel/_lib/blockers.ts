import {
  PO_OPERATIONAL_BLOCKERS_CONTRACT,
  type PoHubChannel,
  type PoHubChannelSource,
  type PoHubSessionScope,
  type PoOperationalBlockersService,
} from '@agimon-ai/po-core/hubChannel';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import { relatedSessions, sessionBlockers } from '../../../../services/blockerHome';

type Projection = ReturnType<NonNullable<PoHubChannelSource['homeFor']>>;
const unavailable: Projection = { coverage: 'unavailable', entities: [] };
export function blockersChannel(scope: PoServerScopeService): PoHubChannel {
  return {
    frameType: 'blockers',
    lifecycle: 'hub',
    start(host) {
      const cache = new Map<string, { workspaceId?: string; projection: Projection }>();
      let current: PoOperationalBlockersService | undefined;
      function refresh(session: PoHubSessionScope) {
        const { workspaceId, sessionId } = session;
        const entry = { workspaceId, projection: unavailable };
        cache.set(sessionId, entry);
        const publish = (projection: Projection) => {
          if (cache.get(sessionId) !== entry) return;
          entry.projection = projection;
          host.publish(sessionId, {});
        };
        if (!current || !workspaceId) {
          publish(unavailable);
          return;
        }
        void sessionBlockers(current, session)
          .then((records) =>
            publish({
              coverage: 'ready',
              entities: records.map((b) => ({
                id: b.id,
                kind: 'blocked',
                title: b.action.trim().slice(0, 160) || 'Blocked',
                updatedAt: new Date(b.createdAt).toISOString(),
                sessionId,
                relatedSessionIds: relatedSessions(b),
              })),
            }),
          )
          .catch(() => publish(unavailable));
      }
      const refreshAll = () => host.sessions().forEach(refresh);
      const stop = scope.follow(PO_OPERATIONAL_BLOCKERS_CONTRACT, (service) => {
        current = service;
        const unsubscribe = service.onChanged(refreshAll);
        refreshAll();
        return () => {
          unsubscribe();
          current = undefined;
          refreshAll();
        };
      });
      return {
        payloadFor: () => ({}),
        homeFor({ sessionId, workspaceId }) {
          const entry = cache.get(sessionId);
          return entry && entry.workspaceId === workspaceId ? entry.projection : unavailable;
        },
        sessionAdded: refresh,
        sessionRemoved(id) {
          cache.delete(id);
        },
        close() {
          stop();
          cache.clear();
        },
      };
    },
  };
}
