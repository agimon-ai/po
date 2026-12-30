import type { ProtocolLink } from '@agimon-ai/po-contract';
import { poForbidden } from '@agimon-ai/po-contract';
import type { PoProtocolService } from '@agimon-ai/po-transport';

import type { PoClientMetadata } from '../schemas/clientMetadata';
import type { PoHubMediaIdentity, PoHubMediaRegistration } from '../schemas/hubChannel';
import { humanActorRecipientId } from '../schemas/humanIdentity';
import type { OpenSessionRecord } from '../schemas/openSessionRecord';
import { accountRelayAllows } from '../schemas/packageApiCaller';
import type { ServerTelemetry } from '../services/serverTelemetry';
import { classifyProtocolError } from './classifyProtocolError';
import { generationContext } from './generationGate';
import { harnessErrorMessage } from './harnessErrorMessage';
import { remoteSessionChat } from './headlessCollaboration';
import type { HeadlessHub } from './headlessHub';
import { serveHubContract } from './headlessHubContract';
import {
  serveHubAccess,
  serveHubAssistantSettings,
  serveHubLifecycle,
  serveHubNotifications,
  serveHubRevisions,
} from './headlessHubFeeds';
import {
  acceptedTransportLink,
  permitsDormant,
  permitsSession,
  verifiedResumeIdentity,
  type Connection,
  type ConnectionAccess,
  type HeadlessServeContext,
  type Principal,
} from './headlessProtocolViews';
import { serveChannels, serveSessionBindings, serveThreads } from './headlessSessionStreams';
import { reportingLargeFrames } from './largeFrameLink';
export { sessionPresentActors } from './durableCollaboration';
import { sessionParticipation as runtimeParticipation } from './sessionParticipation';
import { createThreadJournals } from './threadJournals';
import { registerVoiceAuthority } from './voiceAdmissionAuthority';
export { CLOUD_CHAT_METHODS, collaborationSubject, type ConnectionAccess } from './headlessProtocolViews';

/** Only the admission view crosses into host approval wiring, never raw journal storage. */
export function sessionParticipation(runtime: object) {
  const binding = runtimeParticipation(runtime);
  if (!binding) return undefined;
  const { controller } = binding;
  return {
    bindDecision: binding.bindDecision,
    controller: { isEnabled: controller.isEnabled, onChange: (listener: () => void) => controller.onChange(listener) },
  };
}
export interface HeadlessProtocol {
  resolveMediaRegistration(
    identity: PoHubMediaIdentity,
    client: PoClientMetadata,
    sessionId?: string,
    rotate?: boolean,
  ): PoHubMediaRegistration | undefined;
  remoteChat(
    sessionId: string,
    actor: Parameters<typeof remoteSessionChat>[2],
    current: (write: boolean) => boolean,
    signal: AbortSignal,
  ): ReturnType<typeof remoteSessionChat>;
  /** Hands an authenticated link to the shared host. Without `access` it sees everything Desktop does not own. */
  accept(link: ProtocolLink, access?: Partial<ConnectionAccess>): void;
  /** Rechecks every connection after access changed: one holding a session it may no longer reach is dropped. */
  reauthorize(): void;
  /** Immediately retire matching hosted connections even before socket close notification. */
  revokeViewer(
    filter: (viewer: NonNullable<ConnectionAccess['viewerIdentity']>) => boolean,
    code?: number,
    reason?: string,
  ): void;
  close(): Promise<void>;
}
const DEFAULT_MAX_MEDIA_OWNERS = 1024;
const DEFAULT_MAX_MEDIA_SCOPES_PER_OWNER = 256;
const DEFAULT_MAX_MEDIA_ROUTES_PER_CONNECTION = 256;
function positiveIntegerCeiling(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) throw new RangeError(`${name} must be a positive integer.`);
  return value;
}

/** One protocol server for every browser, native and relayed connection over the process-local hub. */
export function createHeadlessProtocol(options: {
  hub: HeadlessHub;
  protocol: Pick<PoProtocolService, 'createServer'>;
  telemetry?: ServerTelemetry;
  onChannelSize?: HeadlessServeContext['onChannelSize'];
  onNotice?: (message: string) => void;
  /** Recorded sessions the server has not reopened. */
  dormantSessions?: () => readonly OpenSessionRecord[];
  /** Maximum distinct media client families tracked at once. */
  maxMediaOwners?: number;
  /** Maximum distinct mount scopes retained per media client family, including retired exact mounts. */
  maxMediaScopesPerOwner?: number;
  /** Maximum distinct session routes cached per connection. */
  maxMediaRoutesPerConnection?: number;
}): HeadlessProtocol {
  const hub = options.hub;
  const maxMediaOwners = positiveIntegerCeiling(options.maxMediaOwners, DEFAULT_MAX_MEDIA_OWNERS, 'maxMediaOwners');
  const maxMediaScopesPerOwner = positiveIntegerCeiling(
    options.maxMediaScopesPerOwner,
    DEFAULT_MAX_MEDIA_SCOPES_PER_OWNER,
    'maxMediaScopesPerOwner',
  );
  const maxMediaRoutesPerConnection = positiveIntegerCeiling(
    options.maxMediaRoutesPerConnection,
    DEFAULT_MAX_MEDIA_ROUTES_PER_CONNECTION,
    'maxMediaRoutesPerConnection',
  );
  const dormantSessions = () => (options.dormantSessions === undefined ? [] : options.dormantSessions());
  const connections = new Map<string, Connection>();
  let generation = 0;
  // A single authenticated link may carry independent host and session transports.
  const mediaOwners = new Map<string, Map<string, string>>();
  const mediaKey = (identity: PoHubMediaIdentity, client: PoClientMetadata) =>
    JSON.stringify([identity.verifiedPrincipal, identity.originHostId, client.deviceId, client.instanceId]);
  const ownerFor = (key: string, sessionId?: string) => {
    const owners = mediaOwners.get(key);
    if (!owners) return undefined;
    if (sessionId !== undefined) {
      const exact = owners.get('session:' + sessionId);
      if (exact) return exact;
      const workspace = hub.session(sessionId)?.workspaceId;
      if (workspace !== undefined && owners.has('workspace:' + workspace)) return owners.get('workspace:' + workspace);
    }
    return owners.get('host');
  };
  const viewers = new Map<string, NonNullable<ConnectionAccess['viewerIdentity']>>();
  const retireDesktop = new Map<string, () => void>();
  const disconnect = (connectionId: string): void => {
    const connection = connections.get(connectionId);
    if (!connection) return;
    connections.delete(connectionId);
    retireDesktop.get(connectionId)?.();
    retireDesktop.delete(connectionId);
    // Retain retired exact mount ids while a broader socket could otherwise revive stale credentials.
    for (const [key, owners] of mediaOwners) {
      if (![...owners.values()].some((id) => connections.has(id))) mediaOwners.delete(key);
    }
    viewers.delete(connectionId);
    connection.sessionHolds.clear();
    hub.disconnectChannels(connectionId);
  };
  const threads = createThreadJournals({
    resolve: (sessionId, threadId) => hub.childThread(sessionId, threadId),
    watch: (sessionId, threadId, ready) => hub.watchChildThread?.(sessionId, threadId, ready),
  });
  let failures = 0;
  const server = options.protocol.createServer<Principal>({
    name: 'headless',
    onError: (error, request) => {
      options.onNotice?.(`headless protocol error (${harnessErrorMessage(error)})`);
      failures += 1;
      // Exported notices lose their text; record a safe category and count so repeats are kept distinct.
      void options.telemetry
        ?.recordError('po_server.protocol_failed', error, {
          'failure.count': failures,
          'failure.kind': classifyProtocolError(error),
          ...(request === undefined ? {} : { 'protocol.request_name': request }),
        })
        .catch((failure: unknown) =>
          options.onNotice?.(`protocol failure telemetry failed (${harnessErrorMessage(failure)})`),
        );
    },
  });
  const connectionOf = (principal: Principal): Connection & { connectionId: string } => {
    const connection = connections.get(principal.connectionId);
    if (connection === undefined) throw poForbidden('This connection has closed.');
    return { ...connection, connectionId: principal.connectionId };
  };
  const reachable = (connection: Connection, sessionId: string): boolean =>
    connection.current() && permitsSession(hub, connection.mount, sessionId, (id) => connection.authorizeSession(id));

  // A Desktop claim, or a share taken back, makes every reference the connection holds to that session gone at once.
  const reauthorize = (): void => {
    server.purgeResume?.();
    for (const [connectionId, connection] of connections) {
      // A session mount is bound even before the peer takes its first hold. Interaction downgrades
      // keep read access and flow through the live access feed and per-call interaction checks.
      const { mount } = connection;
      const mountRevoked =
        !connection.current() || (mount.scope === 'session' && !connection.authorizeSession(mount.sessionId));
      let revoked = mountRevoked;
      for (const sessionId of connection.sessionHolds.keys())
        if (!connection.authorizeSession(sessionId)) revoked = true;
      if (!revoked) continue;
      disconnect(connectionId);
      // Losing a nested hold changes capabilities; losing the mount itself revokes access entirely.
      server.revoke({ connectionId }, 4403, mountRevoked ? 'access_revoked' : 'capabilities_changed');
    }
    // Lists are recomputed for everyone still connected, so a session newly shared or hidden shows at once.
    for (const refresh of sessionLists) refresh();
  };
  /** Live projections recomputed after caller authority changes. */
  const sessionLists = new Set<() => void>();
  const stopClaims = hub.computerUse?.subscribe?.(reauthorize);

  const ctx: HeadlessServeContext = {
    hub,
    server,
    threads,
    sessionLists,
    telemetry: options.telemetry,
    onNotice: options.onNotice,
    onChannelSize: options.onChannelSize,
    dormantSessions,
    connectionOf,
    reachable,
  };
  serveHubLifecycle(ctx);
  serveHubAccess(ctx);
  serveHubContract(ctx);
  serveHubNotifications(ctx);

  const stopLiveRecipientChecker = hub.registerLiveRecipientChecker?.((recipientId, sessionId) => {
    for (const connection of connections.values()) {
      if (
        humanActorRecipientId(connection.humanActor) === recipientId &&
        connection.current() &&
        reachable(connection, sessionId)
      ) {
        return true;
      }
    }
    return false;
  });
  serveHubAssistantSettings(ctx);
  serveHubRevisions(ctx);
  serveThreads(ctx);
  serveChannels(ctx);
  const clearSessionBindings = serveSessionBindings(ctx);

  let closing: Promise<void> | undefined;
  return {
    resolveMediaRegistration(identity, client, sessionId, rotate = false) {
      if (closing || !client.instanceId) return undefined;
      // Select before authorizing: a denied exact mount must not fall through to a broader socket.
      const id = ownerFor(mediaKey(identity, client), sessionId);
      return id === undefined ? undefined : connections.get(id)?.mediaRegistration(sessionId, rotate);
    },
    remoteChat: (sessionId, actor, current, signal) =>
      remoteSessionChat(hub, sessionId, actor, (write) => closing === undefined && current(write), signal),
    accept(link, access = {}) {
      if (closing !== undefined) return link.close();
      const relay = access.accountRelay;
      const mount = access.mount ?? { scope: 'host' };
      const identity = access.mediaIdentity;
      const client = access.client;
      const mediaKeyForConnection =
        !relay &&
        !access.cloudChat &&
        identity?.verifiedPrincipal &&
        identity.originHostId &&
        client?.instanceId &&
        client.deviceId
          ? mediaKey(identity, client)
          : undefined;
      const mediaScope =
        mount.scope === 'host'
          ? 'host'
          : mount.scope === 'session'
            ? 'session:' + mount.sessionId
            : 'workspace:' + mount.workspaceId;
      if (mediaKeyForConnection !== undefined) {
        const existingOwners = mediaOwners.get(mediaKeyForConnection);
        if (!existingOwners && mediaOwners.size >= maxMediaOwners) {
          options.onNotice?.(`headless protocol media owner ceiling reached (${maxMediaOwners}); rejecting connection`);
          return link.close();
        }
        // Never evict a retired exact mount tombstone to make room for a new scope.
        if (existingOwners && !existingOwners.has(mediaScope) && existingOwners.size >= maxMediaScopesPerOwner) {
          options.onNotice?.(
            `headless protocol media scope ceiling reached (${maxMediaScopesPerOwner}); rejecting connection`,
          );
          return link.close();
        }
      }
      const connectionId = crypto.randomUUID();
      const scope = () => relay && access.accountRelayScope?.(relay);
      const permits = (id: string, action: 'view' | 'send' | 'reviewApprovals') => {
        if (!current()) return false;
        const live = hub.session(id);
        const workspace = live ? live.workspaceId : dormantSessions().find((row) => row.sessionId === id)?.workspaceId;
        return (
          workspace !== undefined &&
          (mount.scope === 'host' ||
            (workspace === mount.workspaceId && (mount.scope === 'workspace' || mount.sessionId === id))) &&
          accountRelayAllows(scope(), action, workspace, id) &&
          hub.workspaces().some((row) => row.id === workspace) &&
          access.authorizeSession?.(id) === true &&
          (action === 'view' || access.authorizeInteract?.(id) === true)
        );
      };
      const authorizeSession = relay
        ? (id: string) => permits(id, 'view')
        : (access.authorizeSession ?? ((id: string) => !hub.computerUse?.ownsSession?.(id)));
      const authorizeDesktop = access.authorizeDesktop ?? (() => false);
      const internalContainerBridge =
        relay || access.cloudChat || access.humanActor ? undefined : access.internalContainerBridge;
      const current = () =>
        connections.has(connectionId) && (access.current?.() ?? true) && (!relay || scope()?.view === true);
      if (access.viewerIdentity) viewers.set(connectionId, { ...access.viewerIdentity });
      const authorizeInteract = relay
        ? (id: string) => permits(id, 'send')
        : (access.authorizeInteract ?? (() => !access.cloudChat));
      let registered: (registrationId: string) => PoHubMediaRegistration | undefined = () => undefined;
      let mediaRegistration: Connection['mediaRegistration'] = () => undefined;
      if (mediaKeyForConnection !== undefined && identity && client?.instanceId) {
        const { deviceId, instanceId } = client;
        const key = mediaKeyForConnection;
        const owners = mediaOwners.get(key) ?? new Map<string, string>();
        const displaced = owners.get(mediaScope);
        owners.set(mediaScope, connectionId);
        if (displaced) retireDesktop.get(displaced)?.();
        mediaOwners.set(key, owners);
        const routes = new Map<string | undefined, PoHubMediaRegistration>();
        const retire = new Map<string | undefined, () => void>();
        retireDesktop.set(connectionId, () => {
          for (const revoke of retire.values()) revoke();
          retire.clear();
        });
        registered = (registrationId) => {
          for (const [sessionId, entry] of routes) {
            if (entry.registrationId === registrationId) return mediaRegistration(sessionId);
          }
          return undefined;
        };
        mediaRegistration = (sessionId, rotate = false) => {
          if (
            !current() ||
            ownerFor(key, sessionId) !== connectionId ||
            (sessionId === undefined
              ? !connection.authorizeHost()
              : !reachable(connection, sessionId) || !connection.authorizeInteract(sessionId))
          )
            return undefined;
          const previous = routes.get(sessionId);
          if (!rotate && previous) return previous;
          if (!previous && routes.size >= maxMediaRoutesPerConnection) {
            options.onNotice?.(
              `headless protocol media route ceiling reached (${maxMediaRoutesPerConnection}); rejecting route`,
            );
            return undefined;
          }
          const registration: PoHubMediaRegistration = Object.defineProperty(
            {
              verifiedPrincipal: identity.verifiedPrincipal,
              originHostId: identity.originHostId,
              hubConnectionId: connectionId,
              logicalDeviceId: deviceId,
              instanceId,
              registrationId: crypto.randomUUID(),
              registrationGeneration: ++generation,
              mediaConnectionId: crypto.randomUUID(),
            },
            'authorizeSessionOwner',
            {
              value: async () => {
                if (!sessionId || mediaRegistration(sessionId) !== registration) return false;
                return (
                  (await connection.authorizeSessionOwner?.(sessionId)) === true &&
                  mediaRegistration(sessionId) === registration
                );
              },
            },
          );
          routes.set(sessionId, registration);
          registerVoiceAuthority(connection, sessionId, registration, retire, reachable);
          return Object.freeze(registration);
        };
      }
      connections.set(connectionId, {
        accountRelay: relay,
        accountRelayScope: access.accountRelayScope,
        accountRelayApproval: relay ? (id) => permits(id, 'reviewApprovals') : undefined,
        channelSubscriptions: new Set(),
        mediaRegistration,
        viewerIdentity: viewers.get(connectionId),
        authorizeConnection: access.authorizeConnection,
        mount,
        client: access.client,
        interactiveChannel: access.cloudChat ? undefined : access.interactiveChannel,
        humanActor: access.humanActor,
        receiptOwnerHostId: access.receiptOwnerHostId,
        isActorCurrent: access.isActorCurrent,
        authorizeSession,
        // The access feed, plugin calls and channels must agree with the mirror's read-only session binding.
        authorizeInteract: (id) =>
          current() &&
          (internalContainerBridge === true || !hub.session(id)?.host?.agentSession) &&
          authorizeInteract(id) === true,
        authorizeHost: relay ? () => false : (access.authorizeHost ?? (() => true)),
        authorizeSessionOwner: relay ? () => false : access.authorizeSessionOwner,
        collaborationAudience: access.collaborationAudience,
        validateRecipients: access.validateRecipients,
        notifyAttention: access.notifyAttention,
        authorizeHostOwner: relay ? () => false : access.authorizeHostOwner,
        // Legacy local defaults do not admit an attributed collaboration route.
        collaboration:
          access.current &&
          access.authorizeSession &&
          access.authorizeInteract &&
          (!access.cloudChat || access.mount?.scope === 'session')
            ? access.collaboration
            : undefined,
        internalContainerBridge,
        current,
        authorizeDesktop,
        authorizeComputerUse: access.authorizeComputerUse ?? (() => authorizeDesktop()),
        ...(access.cloudChat === true ? { cloudChat: true as const } : {}),
        sessionHolds: new Map(),
        trackSession(sessionId: string) {
          const holds = this.sessionHolds;
          holds.set(sessionId, (holds.get(sessionId) ?? 0) + 1);
          let released = false;
          return () => {
            if (released) return;
            released = true;
            const next = (holds.get(sessionId) ?? 0) - 1;
            if (next <= 0) holds.delete(sessionId);
            else holds.set(sessionId, next);
          };
        },
      });
      const connection = connections.get(connectionId)!;
      hub.bindChannelConnection?.(connectionId, {
        connection: (registrationId) =>
          current()
            ? {
                connectionId,
                client: connection.client,
                humanActor: connection.humanActor,
                mediaRegistration: registrationId ? registered(registrationId) : undefined,
                canInteract: (id) => reachable(connection, id) && connection.authorizeInteract(id),
                interactableDormantSessions: () => {
                  if (!current()) return [];
                  const registered = new Set(hub.workspaces().map(({ id }) => id));
                  return dormantSessions()
                    .filter(
                      (row) =>
                        !hub.session(row.sessionId) &&
                        registered.has(row.workspaceId) &&
                        permitsDormant(connection.mount, row) &&
                        connection.authorizeSession(row.sessionId) &&
                        connection.authorizeInteract(row.sessionId),
                    )
                    .map(({ sessionId, workspaceId, name }) => ({ sessionId, workspaceId, name: name ?? '' }));
                },
              }
            : undefined,
        subscribed: (id, type, registrationId) =>
          [...connection.channelSubscriptions].some((check) => check(id, type)) &&
          (registrationId === undefined || mediaRegistration(id)?.registrationId === registrationId),
      });
      link.onClose(() => disconnect(connectionId));
      const metered = reportingLargeFrames(link, options.onNotice, options.telemetry);
      // Inbound protocol frames are independent requests, never continuations of whichever request opened the wire.
      const reported: ProtocolLink = {
        ...metered,
        onMessage: (listener) => metered.onMessage((data) => generationContext.run(undefined, () => listener(data))),
      };
      const authorize = relay
        ? (direction: 'inbound' | 'outbound') =>
            current() &&
            (mount.scope !== 'session' || authorizeSession(mount.sessionId)) &&
            (access.authorizeConnection?.(direction) ?? true)
        : access.authorizeConnection;
      const transport = acceptedTransportLink(
        reported,
        verifiedResumeIdentity(access, mount),
        authorize,
        () => connections.has(connectionId),
        () => disconnect(connectionId),
      );
      server.accept(transport, { connectionId });
    },
    reauthorize,
    revokeViewer(filter, code = 4401, reason = 'access_revoked') {
      server.purgeResume?.();
      for (const [connectionId, viewer] of viewers) {
        if (!filter(viewer)) continue;
        disconnect(connectionId);
        server.revoke({ connectionId }, code, reason);
      }
    },
    close() {
      closing ??= (async () => {
        stopClaims?.();
        stopLiveRecipientChecker?.();
        threads.close();
        clearSessionBindings();
        await server.close();
      })();
      return closing;
    },
  };
}
