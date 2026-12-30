import { createLiveValue, poForbidden } from '@agimon-ai/po-contract';

import { poRevisionsToWire } from '../exports/pluginProtocol';
import {
  PoHubAccessContract,
  PoHubAssistantSettingsContract,
  PoHubLifecycleContract,
  PoHubNotificationsContract,
  PoHubRevisionsContract,
  type HubAssistantSettingsRef,
  type HubLifecycleSnapshot,
} from '../exports/sessionProtocol';
import { humanActorRecipientId } from '../schemas/humanIdentity';
import {
  lifecycleRow,
  permitsDormant,
  reconcileRowMap,
  sameRowValue,
  type HeadlessServeContext,
} from './headlessProtocolViews';

export function serveHubLifecycle(ctx: HeadlessServeContext): void {
  const { hub, server, connectionOf, reachable, dormantSessions, sessionLists } = ctx;
  server.serve(
    PoHubLifecycleContract,
    (_params, principal, self) => {
      const connection = connectionOf(principal);
      if (connection.cloudChat) throw poForbidden('This connection may not make that call.');
      const sessions = createLiveValue<Record<string, HubLifecycleSnapshot>>(Object.create(null));
      let cached: Record<string, HubLifecycleSnapshot> = sessions.value;
      const refresh = (): void => {
        const rows: Record<string, HubLifecycleSnapshot> = Object.create(null);
        if (connection.current()) {
          const registered = new Set(hub.workspaces().map((workspace) => workspace.id));
          const dormant = new Map(dormantSessions().map((record) => [record.sessionId, record]));
          for (const snapshot of hub.lifecycle.list()) {
            const record = dormant.get(snapshot.sessionId);
            if (
              !reachable(connection, snapshot.sessionId) &&
              !(
                record !== undefined &&
                registered.has(record.workspaceId) &&
                connection.authorizeSession(record.sessionId) &&
                permitsDormant(connection.mount, record)
              )
            )
              continue;
            // Only public host-defined codes cross this boundary, never arbitrary transition reasons.
            rows[snapshot.sessionId] = lifecycleRow(snapshot);
          }
        }
        const reconciled = reconcileRowMap(cached, rows, true);
        if (reconciled.changed) {
          cached = reconciled.next;
          sessions.replace(cached);
        }
      };
      const patchUpsert = (sessionId: string): void => {
        if (!connection.current()) {
          if (Object.keys(cached).length > 0) refresh();
          return;
        }
        if (!reachable(connection, sessionId)) {
          if (Object.hasOwn(cached, sessionId)) refresh();
          return;
        }
        const snapshot = hub.lifecycle.snapshot(sessionId);
        if (snapshot === undefined) {
          if (Object.hasOwn(cached, sessionId)) refresh();
          return;
        }
        const row = lifecycleRow(snapshot);
        if (Object.hasOwn(cached, sessionId) && sameRowValue(cached[sessionId], row)) return;
        cached = Object.assign(Object.create(null) as Record<string, HubLifecycleSnapshot>, cached, {
          [sessionId]: row,
        });
        sessions.replace(cached);
      };
      self.subscribe(() => {
        refresh();
        sessionLists.add(refresh);
        const stopLifecycle = hub.lifecycle.subscribe(refresh);
        // Rows change with lifecycle, reachability and dormant records, never with streamed frames or channels.
        const stopHub = hub.onEvent((event) => {
          if (event.kind === 'upsert') {
            patchUpsert(event.session.id);
            return;
          }
          if (
            event.kind === 'removed' ||
            event.kind === 'dormant_changed' ||
            event.kind === 'workspace_upsert' ||
            event.kind === 'workspace_removed'
          )
            refresh();
        });
        return () => {
          sessionLists.delete(refresh);
          stopLifecycle();
          stopHub();
        };
      });
      return { sessions };
    },
    { resume: true },
  );
}

export function serveHubAccess(ctx: HeadlessServeContext): void {
  const { hub, server, connectionOf, reachable, dormantSessions, sessionLists } = ctx;
  server.serve(
    PoHubAccessContract,
    (_params, principal, self) => {
      const connection = connectionOf(principal);
      const interact = createLiveValue<Record<string, boolean>>({});
      let cached: Record<string, boolean> = interact.value;
      const refresh = (): void => {
        const rights: Record<string, boolean> = {};
        if (connection.current()) {
          for (const session of hub.snapshot())
            if (reachable(connection, session.id)) rights[session.id] = connection.authorizeInteract(session.id);
          const registered = new Set(hub.workspaces().map((workspace) => workspace.id));
          for (const record of dormantSessions())
            if (
              registered.has(record.workspaceId) &&
              connection.authorizeSession(record.sessionId) &&
              permitsDormant(connection.mount, record)
            )
              rights[record.sessionId] = connection.authorizeInteract(record.sessionId);
        }
        const reconciled = reconcileRowMap(cached, rights);
        if (reconciled.changed) {
          cached = reconciled.next;
          interact.replace(cached);
        }
      };
      const patchUpsert = (sessionId: string): void => {
        if (!connection.current()) {
          if (Object.keys(cached).length > 0) refresh();
          return;
        }
        if (!reachable(connection, sessionId)) {
          if (Object.hasOwn(cached, sessionId)) refresh();
          return;
        }
        const right = connection.authorizeInteract(sessionId);
        if (Object.hasOwn(cached, sessionId) && cached[sessionId] === right) return;
        cached = { ...cached, [sessionId]: right };
        interact.replace(cached);
      };
      self.subscribe(() => {
        refresh();
        sessionLists.add(refresh);
        const stop = hub.onEvent((event) => {
          if (event.kind === 'upsert') {
            patchUpsert(event.session.id);
            return;
          }
          if (
            event.kind === 'removed' ||
            event.kind === 'dormant_changed' ||
            event.kind === 'workspace_upsert' ||
            event.kind === 'workspace_removed'
          )
            refresh();
        });
        return () => {
          sessionLists.delete(refresh);
          stop();
        };
      });
      return { interact };
    },
    { resume: true },
  );
}

export function serveHubNotifications(ctx: HeadlessServeContext): void {
  const { hub, server, connectionOf, reachable } = ctx;
  server.serve(PoHubNotificationsContract, (_params, principal) => {
    const connection = connectionOf(principal);
    return {
      ackNotificationDelivery: async ({ sessionId, eventKey }) => {
        if (connection.accountRelay) throw poForbidden('This connection may not make that call.');
        if (!connection.current() || !reachable(connection, sessionId)) {
          throw poForbidden('You cannot acknowledge notifications for this session.');
        }
        const recipientId = humanActorRecipientId(connection.humanActor);
        // If transport cannot establish recipient identity, retain normal push rather than suppressing.
        if (!recipientId || !eventKey.trim()) return;
        hub.recordNotificationDelivery?.({ recipientId, sessionId, eventKey });
      },
    };
  });
}

export function serveHubAssistantSettings(ctx: HeadlessServeContext): void {
  const { hub, server, connectionOf, reachable, dormantSessions, sessionLists } = ctx;
  server.serve(PoHubAssistantSettingsContract, (_params, principal, self) => {
    const connection = connectionOf(principal);
    const allowed = () =>
      !connection.cloudChat && connection.mount.scope === 'host' && connection.current() && connection.authorizeHost();
    if (!allowed()) throw poForbidden('Only the host may read the assistant settings feed.');
    const settings = createLiveValue<HubAssistantSettingsRef['settings']['value']>(Object.create(null));
    let cached: HubAssistantSettingsRef['settings']['value'] = settings.value;
    const refresh = (): void => {
      const rows: HubAssistantSettingsRef['settings']['value'] = Object.create(null);
      if (allowed()) {
        const registered = new Set(hub.workspaces().map((workspace) => workspace.id));
        for (const record of dormantSessions()) {
          if (
            record.bot !== undefined &&
            registered.has(record.workspaceId) &&
            connection.authorizeSession(record.sessionId)
          )
            rows[record.sessionId] = { bot: record.bot, botRevision: record.botRevision ?? 0 };
        }
        for (const session of hub.snapshot()) {
          delete rows[session.id];
          if (session.bot !== undefined && reachable(connection, session.id))
            rows[session.id] = { bot: session.bot, botRevision: session.botRevision ?? 0 };
        }
      }
      const reconciled = reconcileRowMap(cached, rows, true);
      if (reconciled.changed) {
        cached = reconciled.next;
        settings.replace(cached);
      }
    };
    const patchUpsert = (sessionId: string): void => {
      if (!allowed()) {
        if (Object.keys(cached).length > 0) refresh();
        return;
      }
      const authoritative = hub.session(sessionId);
      if (authoritative !== undefined && authoritative.bot !== undefined && reachable(connection, sessionId)) {
        const row = { bot: authoritative.bot, botRevision: authoritative.botRevision ?? 0 };
        if (Object.hasOwn(cached, sessionId) && sameRowValue(cached[sessionId], row)) return;
        cached = Object.assign(Object.create(null) as HubAssistantSettingsRef['settings']['value'], cached, {
          [sessionId]: row,
        });
        settings.replace(cached);
        return;
      }
      if (Object.hasOwn(cached, sessionId)) refresh();
    };
    self.subscribe(() => {
      refresh();
      sessionLists.add(refresh);
      const stop = hub.onEvent((event) => {
        if (event.kind === 'upsert') {
          patchUpsert(event.session.id);
          return;
        }
        if (
          event.kind === 'removed' ||
          event.kind === 'dormant_changed' ||
          event.kind === 'workspace_upsert' ||
          event.kind === 'workspace_removed'
        )
          refresh();
      });
      return () => {
        sessionLists.delete(refresh);
        stop();
      };
    });
    return { settings };
  });
}

export function serveHubRevisions(ctx: HeadlessServeContext): void {
  const { hub, server, connectionOf } = ctx;
  server.serve(
    PoHubRevisionsContract,
    (_params, principal, self) => {
      const { mount, cloudChat, accountRelay } = connectionOf(principal);
      if (cloudChat || accountRelay) throw poForbidden('This connection may not make that call.');
      const visibleRevisions = (): Record<string, number> => {
        const revisions = hub.revisions?.() ?? {};
        if (mount.scope === 'host') return { ...revisions };
        const own = `workspace:${mount.workspaceId}:`;
        return Object.fromEntries(
          Object.entries(revisions).filter(([topic]) => topic.startsWith('host:') || topic.startsWith(own)),
        );
      };
      const revisions = createLiveValue<Record<string, number>>({});
      self.subscribe(() => {
        revisions.replace(poRevisionsToWire(visibleRevisions()));
        return hub.onEvent((event) => {
          if (event.kind === 'revisions') revisions.replace(poRevisionsToWire(visibleRevisions()));
        });
      });
      return { revisions };
    },
    { resume: true },
  );
}
