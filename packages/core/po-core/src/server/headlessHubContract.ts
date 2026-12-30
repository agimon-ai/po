import { createLiveValue, poForbidden } from '@agimon-ai/po-contract';

import {
  poPluginCallFromWire,
  poRevisionsToWire,
  type PoPluginCall,
  type PoPluginWireCall,
} from '../exports/pluginProtocol';
import {
  PoHubContract,
  type HubNotice,
  type HubSessionView,
  type HubWorkspaceView,
  type JsonValue,
} from '../exports/sessionProtocol';
import {
  invalidatedIdleNoticeId,
  isPoNotificationEntryData,
  PO_IDLE_FEEDBACK_REF_KIND,
  PO_NOTIFICATION_ENTRY_TYPE,
} from '../schemas/notification';
import { poClientMetadataFrom } from '../services/clientMetadata/_lib/codec';
import type { HeadlessHubEvent } from './headlessHub';
import {
  MAX_PENDING_NOTICES,
  dormantView,
  permitsDormant,
  permitsSession,
  reconcileRowMap,
  sameRowValue,
  sessionView,
  type HeadlessServeContext,
} from './headlessProtocolViews';

const NETWORK_DELIVERY = 'po/network-delivery';
const LOCAL_SESSION_ID = /^[A-Za-z0-9_-]+$/u;

export function serveHubContract(ctx: HeadlessServeContext): void {
  const { hub, server, connectionOf, reachable, dormantSessions, sessionLists } = ctx;
  server.serve(
    PoHubContract,
    (_params, principal, self) => {
      const connection = connectionOf(principal);
      const { mount, accountRelay } = connection;
      const relayScope = () => accountRelay && connection.accountRelayScope?.(accountRelay);
      const project = (row: HubSessionView): HubSessionView => {
        if (!accountRelay) return row;
        // Cross-session references and extension-supplied metadata have no independent grant.
        return {
          id: row.id,
          workspaceId: row.workspaceId,
          name: row.name,
          cwd: row.cwd,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          phase: row.phase,
          phaseSince: row.phaseSince,
          attach: row.attach,
          pendingMessageCount: row.pendingMessageCount,
          everPrompted: row.everPrompted,
          awaitingInput: row.awaitingInput,
          ...(row.dormant ? { dormant: true } : {}),
        };
      };
      const visibleSessions = (): Record<string, HubSessionView> => {
        const views: Record<string, HubSessionView> = {};
        for (const session of hub.snapshot())
          if (reachable(connection, session.id)) views[session.id] = project(sessionView(session));
        // A dormant record of a removed workspace has no HTTP list to come from, so clients would never agree on it.
        const registered = new Set(hub.workspaces().map((workspace) => workspace.id));
        const pass = { cache: new Map<string, unknown>() };
        for (const record of dormantSessions())
          if (
            views[record.sessionId] === undefined &&
            registered.has(record.workspaceId) &&
            connection.authorizeSession(record.sessionId) &&
            permitsDormant(mount, record)
          )
            views[record.sessionId] = project(
              dormantView(
                record,
                accountRelay ? undefined : hub.sessionPendingApprovalCount?.(record.sessionId),
                accountRelay ? undefined : hub.dormantSessionProfile?.(record, pass),
                accountRelay ? undefined : hub.sessionIdentity?.(record.sessionId),
                accountRelay ? undefined : hub.sessionPendingAsks?.(record.sessionId),
              ),
            );
        return views;
      };
      const visibleWorkspaces = (): Record<string, HubWorkspaceView> => {
        const views: Record<string, HubWorkspaceView> = {};
        for (const workspace of hub.workspaces())
          if (
            (mount.scope === 'host' || workspace.id === mount.workspaceId) &&
            (!accountRelay ||
              (connection.current() && relayScope()?.workspaces.some((row) => row.workspaceId === workspace.id)))
          )
            views[workspace.id] = {
              id: workspace.id,
              root: workspace.root,
              ...(workspace.kind === undefined ? {} : { kind: workspace.kind }),
              ...(workspace.name === undefined ? {} : { name: workspace.name }),
              ...(workspace.sandbox === undefined ? {} : { sandbox: workspace.sandbox }),
              ...(workspace.sandboxState === undefined ? {} : { sandboxState: workspace.sandboxState }),
              ...(workspace.sandboxReason === undefined ? {} : { sandboxReason: workspace.sandboxReason }),
              available: workspace.available !== false,
            };
        return views;
      };
      // Filled when the object activates, so a hold never computes its views twice.
      const sessions = createLiveValue<Record<string, HubSessionView>>({});
      let cachedSessions: Record<string, HubSessionView> = sessions.value;
      const workspaces = createLiveValue<Record<string, HubWorkspaceView>>({});
      const pending = createLiveValue<HubNotice[]>([]);
      const visibleCompositions = (): Record<string, number> => {
        if (accountRelay) return {};
        const revisions = hub.compositionRevisions?.() ?? {};
        if (mount.scope === 'host') return { ...revisions };
        const own = `workspace:${mount.workspaceId}`;
        return Object.fromEntries(Object.entries(revisions).filter(([key]) => key === 'host' || key === own));
      };
      const compositions = createLiveValue<Record<string, number>>({});
      // Follow delivery metadata without holding sessions or opening their extension channels.
      const deliveryStops = new Map<string, () => void>();
      const watchDeliveries = (to: string): void => {
        if (
          accountRelay ||
          !hub.directEvents ||
          connection.cloudChat ||
          deliveryStops.has(to) ||
          !LOCAL_SESSION_ID.test(to) ||
          !reachable(connection, to)
        )
          return;
        deliveryStops.set(
          to,
          hub.directEvents.subscribe(
            NETWORK_DELIVERY,
            to,
            (from) => {
              if (
                typeof from !== 'string' ||
                from === to ||
                !LOCAL_SESSION_ID.test(from) ||
                !reachable(connection, from) ||
                !reachable(connection, to)
              )
                return;
              // Cosmetic traffic must not evict dialogs or notifications, even on a slow link.
              if (pending.value.length >= MAX_PENDING_NOTICES) return;
              pending.replace([
                ...pending.value,
                { id: crypto.randomUUID(), sessionId: to, frame: { type: NETWORK_DELIVERY, from } },
              ]);
            },
            { replayLatest: false },
          ),
        );
      };
      const refreshSessions = (): void => {
        if (accountRelay) {
          const next = visibleWorkspaces();
          if (!sameRowValue(workspaces.value, next)) workspaces.replace(next);
        }
        const reconciled = reconcileRowMap(cachedSessions, visibleSessions());
        for (const [id, stop] of deliveryStops) {
          if (!reachable(connection, id)) {
            stop();
            deliveryStops.delete(id);
          }
        }
        for (const id of Object.keys(reconciled.next)) watchDeliveries(id);
        const authorized = pending.value.filter(
          ({ frame, sessionId }) =>
            frame.type !== NETWORK_DELIVERY ||
            (typeof frame.from === 'string' && reachable(connection, frame.from) && reachable(connection, sessionId)),
        );
        if (authorized.length !== pending.value.length) pending.replace(authorized);
        if (reconciled.changed) {
          cachedSessions = reconciled.next;
          sessions.replace(cachedSessions);
        }
      };
      const patchSessionUpsert = (sessionId: string): void => {
        if (!connection.current() || !reachable(connection, sessionId)) {
          if (Object.hasOwn(cachedSessions, sessionId)) refreshSessions();
          return;
        }
        // Resolve authoritative presented row via hub.session(id) so approval/activity overlays stay intact.
        const authoritative = hub.session(sessionId);
        if (authoritative === undefined) {
          refreshSessions();
          return;
        }
        watchDeliveries(sessionId);
        const row = project(sessionView(authoritative));
        if (Object.hasOwn(cachedSessions, sessionId) && sameRowValue(cachedSessions[sessionId], row)) return;
        cachedSessions = { ...cachedSessions, [sessionId]: row };
        sessions.replace(cachedSessions);
      };
      const onHub = (event: HeadlessHubEvent): void => {
        switch (event.kind) {
          case 'upsert':
            patchSessionUpsert(event.session.id);
            return;
          case 'removed':
          case 'dormant_changed':
            // Recomputed rather than patched, so an event before this listener started cannot leave a stale row.
            refreshSessions();
            return;
          case 'workspace_upsert':
          case 'workspace_removed':
            if (accountRelay) refreshSessions();
            else workspaces.replace(visibleWorkspaces());
            return;
          case 'compositions':
            if (accountRelay) return;
            compositions.replace(poRevisionsToWire(visibleCompositions()));
            return;
          case 'frame': {
            if (accountRelay || !reachable(connection, event.sessionId)) return;
            const idleId = invalidatedIdleNoticeId(event.frame);
            const remaining =
              idleId === undefined
                ? pending.value
                : pending.value.filter((notice) => {
                    if (notice.sessionId !== event.sessionId || notice.frame.type !== 'entry_appended') return true;
                    const entry = notice.frame.entry;
                    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return true;
                    return (
                      entry.customType !== PO_NOTIFICATION_ENTRY_TYPE ||
                      !isPoNotificationEntryData(entry.data) ||
                      entry.data.ref?.kind !== PO_IDLE_FEEDBACK_REF_KIND ||
                      entry.data.ref.id !== idleId
                    );
                  });
            const next = [
              ...remaining,
              {
                id: crypto.randomUUID(),
                sessionId: event.sessionId,
                frame: event.frame as Record<string, JsonValue>,
              },
            ];
            if (next.length > MAX_PENDING_NOTICES) {
              const signal = next.findIndex(({ frame }) => frame.type === NETWORK_DELIVERY);
              next.splice(Math.max(0, signal), 1);
            }
            pending.replace(next);
            return;
          }
          case 'channel':
            return;
        }
      };
      self.subscribe(() => {
        refreshSessions();
        if (!accountRelay) workspaces.replace(visibleWorkspaces());
        compositions.replace(poRevisionsToWire(visibleCompositions()));
        sessionLists.add(refreshSessions);
        const stop = hub.onEvent(onHub);
        return () => {
          for (const stop of deliveryStops.values()) stop();
          deliveryStops.clear();
          sessionLists.delete(refreshSessions);
          stop();
        };
      });
      return {
        sessions,
        workspaces,
        pending,
        compositions,
        readHome: async (request) => {
          if (connection.cloudChat) throw poForbidden('This connection may not make that call.');
          if (!hub.readHome) throw new Error('Home read is unavailable.');
          return hub.readHome(request, (id) => reachable(connection, id), !!accountRelay);
        },
        invoke: async (received: PoPluginWireCall, { signal }) => {
          if (connection.cloudChat) throw poForbidden('This connection may not make that call.');
          let call: PoPluginCall = poPluginCallFromWire(received);
          if (accountRelay) {
            const permits = connection.accountRelayApproval;
            if (
              !permits ||
              !connection.current() ||
              signal?.aborted ||
              !relayScope()?.reviewApprovals ||
              call.service !== 'approval'
            )
              throw poForbidden('This connection may not make that call.');
            // Only the host implementation filters eligibility before paging and rechecks on commit.
            if (
              call.mount.scope === 'session' &&
              call.method === 'decide' &&
              call.input &&
              typeof call.input === 'object' &&
              !Array.isArray(call.input)
            ) {
              const { sessionId } = call.mount;
              call = { ...call, mount: { scope: 'host' }, input: { ...call.input, sessionId } };
            } else if (
              mount.scope !== 'host' ||
              call.mount.scope !== 'host' ||
              !['snapshot', 'decide', 'dismiss', 'evidence'].includes(call.method)
            ) {
              throw poForbidden('This connection may not make that call.');
            }
            if (call.method !== 'snapshot') {
              const input = call.input;
              if (
                !input ||
                typeof input !== 'object' ||
                !('sessionId' in input) ||
                typeof input.sessionId !== 'string' ||
                !permits(input.sessionId)
              )
                throw poForbidden('Approval unavailable.');
            }
            return (await hub.invokePlugin(call, 'client-to-server', {
              connectionId: connection.connectionId,
              client: connection.client,
              signal,
              hostOwner: false,
              actor: connection.humanActor,
              interactiveChannel: connection.interactiveChannel,
              accountRelayApproval: (id) => !signal?.aborted && permits(id),
            })) as JsonValue;
          }
          const directVoice = call.service === 'voice' && call.method === 'controlV2';
          let client = connection.client;
          // The host-to-container hop keeps origin hints inside the existing JSON input,
          // without changing po.hub@1 or copying any authenticated caller capability.
          if (call.service === 'po.protocol-forward' && call.method === 'invoke') {
            const envelope = call.input;
            if (
              typeof envelope !== 'object' ||
              envelope === null ||
              Array.isArray(envelope) ||
              Object.keys(envelope).some((key) => !['service', 'method', 'input', 'client'].includes(key)) ||
              !('service' in envelope) ||
              typeof envelope.service !== 'string' ||
              envelope.service.length > 128 ||
              !('method' in envelope) ||
              typeof envelope.method !== 'string' ||
              envelope.method.length > 128 ||
              !('input' in envelope) ||
              JSON.stringify(envelope).length > 8 * 1024 * 1024
            )
              throw new Error('Invalid forwarded plugin call.');
            const parsed = poClientMetadataFrom({
              preface: { poClient: 'client' in envelope ? envelope.client : undefined },
            });
            if ('client' in envelope && parsed.status !== 'ok') throw new Error('Invalid forwarded client metadata.');
            client = parsed.status === 'ok' ? parsed.metadata : undefined;
            call = { mount: call.mount, service: envelope.service, method: envelope.method, input: envelope.input };
            if (call.service === 'po.protocol-forward') throw new Error('Nested forwarding is not supported.');
          }
          const hostOwner = (await connection.authorizeHostOwner?.()) === true;
          if (!connection.current() || signal?.aborted) throw poForbidden('This connection has closed.');
          if (call.mount.scope === 'session' && !connection.authorizeSession(call.mount.sessionId))
            throw poForbidden('This session belongs to its Desktop instance.');
          // A package call may change anything, so watching a session is not enough to make one.
          if (call.mount.scope === 'session' && !connection.authorizeInteract(call.mount.sessionId))
            throw poForbidden('You can view this session, but not act in it.');
          if (call.mount.scope !== 'session' && !connection.authorizeHost())
            throw poForbidden('Only the owner of this computer can do that.');
          if (mount.scope !== 'host') {
            const permitted =
              call.mount.scope === 'session'
                ? permitsSession(hub, mount, call.mount.sessionId)
                : mount.scope === 'workspace' &&
                  call.mount.scope === 'workspace' &&
                  call.mount.workspaceId === mount.workspaceId;
            if (!permitted) throw poForbidden('Plugin is outside this WebSocket scope.');
          }
          const releaseHold =
            call.mount.scope === 'session' ? hub.acquireSessionHold?.(call.mount.sessionId) : undefined;
          try {
            return (await hub.invokePlugin(call, 'client-to-server', {
              connectionId: connection.connectionId,
              client,
              signal,
              hostOwner,
              canInteract: (id) =>
                hostOwner &&
                call.mount.scope === 'host' &&
                !!connection.interactiveChannel &&
                !signal?.aborted &&
                connection.current() &&
                reachable(connection, id) &&
                connection.authorizeInteract(id),
              ...(directVoice && call.mount.scope === 'session'
                ? { mediaRegistration: connection.mediaRegistration(call.mount.sessionId) }
                : {}),
              ...(connection.interactiveChannel ? { interactiveChannel: connection.interactiveChannel } : {}),
              ...(connection.humanActor === undefined ? {} : { actor: connection.humanActor }),
            })) as JsonValue;
          } finally {
            releaseHold?.();
          }
        },
        ackNotice: async ({ id }) => {
          const current = pending.value;
          const next = current.filter((notice) => notice.id !== id);
          if (next.length !== current.length) pending.replace(next);
        },
      };
    },
    { resume: true },
  );
}
