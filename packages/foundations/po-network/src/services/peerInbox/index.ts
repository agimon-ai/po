import type { PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';
import type { PoSessionDeliveryInboxState } from '@agimon-ai/po-session';
import { and, eq, inArray } from 'drizzle-orm';
import { Effect, FiberMap } from 'effect';

import { networkDrizzle } from '../networkDatabase';

/** Coalesce requests while the host opens a sleeping session. The durable inbox owns delivery. */
export const makeInboxWake = Effect.fnUntraced(function* (
  sessions: Pick<PoHubSessionService, 'dormant' | 'isLive' | 'revive'> | undefined,
  onNotice: (message: string) => void,
  database?: ScopedPoDbNamespace,
) {
  const schedule = yield* FiberMap.makeRuntime<never, string, never, void>();
  return (id: string) => {
    if (!sessions?.revive || sessions.isLive(id)) return;
    const wake = Effect.promise(async (signal) => {
      try {
        // Only index signalled recipients, never sweep unrelated paused sessions.
        if (database) {
          const {
            db,
            tables: { inbox: i },
          } = networkDrizzle(database);
          const [pending] = await db
            .select({ entry_seq: i.entry_seq })
            .from(i)
            .where(
              and(
                eq(i.session_key, id),
                eq(i.recipient_key, id),
                eq(i.state, 'accepted'),
                inArray(i.kind, ['session-message', 'session-ask', 'session-reply']),
              ),
            )
            .limit(1);
          if (!pending || signal.aborted || sessions.isLive(id)) return;
        }
        const target = sessions.dormant?.().find((row) => row.sessionId === id);
        if (!target || target.parentSessionId !== undefined) return;
        await sessions.revive?.(id, { automatic: true });
      } catch (error) {
        onNotice(`Inbox wake failed for ${id}: ${error instanceof Error ? error.name : 'Error'}`);
      }
    });
    schedule(id, wake, { onlyIfMissing: true });
  };
});

export type SessionPeerInbox = (
  sourceKey: string,
  type: string,
  payload: unknown,
) => Promise<PoSessionDeliveryInboxState | undefined> | undefined;

/** A session DO admits only its primary session, never a co-resident child. */
export function createPeerInboxRegistry(admittedSessionId?: string, live = () => true) {
  const inboxes = new Map<string, { generation: symbol; inbox: SessionPeerInbox }>();
  let closed = false;
  const admits = (id: string) => !closed && (admittedSessionId === undefined || id === admittedSessionId);
  return {
    register(sessionId: string, inbox: SessionPeerInbox) {
      if (!admits(sessionId)) return () => {};
      const generation = Symbol();
      inboxes.set(sessionId, { generation, inbox });
      return () => {
        if (inboxes.get(sessionId)?.generation === generation) inboxes.delete(sessionId);
      };
    },
    async deliver(targetSessionId: string, ...args: Parameters<SessionPeerInbox>) {
      if (!admits(targetSessionId) || !live()) return undefined;
      return inboxes.get(targetSessionId)?.inbox(...args);
    },
    close() {
      closed = true;
      inboxes.clear();
    },
  };
}

export type PeerInboxRegistry = ReturnType<typeof createPeerInboxRegistry>;
export const PO_PEER_INBOX_CONTRACT = defineServiceContract<PeerInboxRegistry>()('po/peer-inbox', {
  scope: 'host',
  description: 'Session peer inboxes admitted by this host.',
});
