import { createLiveValue, poForbidden, PROTOCOL_LINK_BUFFER_LIMIT } from '@agimon-ai/po-contract';

import {
  PoChannelsContract,
  PoChannelsSelectContract,
  PoThreadContract,
  type JsonValue,
} from '../exports/sessionProtocol';
import { poClientMetadataFrom } from '../services/clientMetadata/_lib/codec';
import { serveAgentSessions, type AgentSessionBinding } from './agentSessionServe';
import { serveHeadlessCollaboration } from './headlessCollaboration';
import { CLOUD_CHAT_METHODS, generationOf, permitsDormant, type HeadlessServeContext } from './headlessProtocolViews';

export function serveThreads(ctx: HeadlessServeContext): void {
  const { hub, server, connectionOf, reachable, threads } = ctx;
  server.serve(PoThreadContract, ({ sessionId, threadId }, principal, self) => {
    const connection = connectionOf(principal);
    if (connection.cloudChat || connection.accountRelay) throw poForbidden('This connection may not make that call.');
    if (!reachable(connection, sessionId)) throw poForbidden(`No session ${sessionId}`);
    const frame = createLiveValue<Record<string, JsonValue> | null>(null);
    self.subscribe(() => {
      const untrackSession = connection.trackSession(sessionId);
      const releaseHold = hub.acquireSessionHold?.(sessionId, 'viewer');
      const tail = threads.subscribe(sessionId, threadId);
      frame.replace((tail.at(-1) ?? null) as Record<string, JsonValue> | null);
      const stop = threads.onFrame((event) => {
        // Each frame is a fresh wrapper around the child's state; the adapter sends only what changed.
        if (event.sessionId === sessionId && event.threadId === threadId)
          frame.replace(event.frame as Record<string, JsonValue>);
      });
      return () => {
        stop();
        threads.unsubscribe(sessionId, threadId);
        releaseHold?.();
        untrackSession();
      };
    });
    return { frame } as never;
  });
}

export function serveChannels(ctx: HeadlessServeContext): void {
  const { hub, server, connectionOf, reachable, sessionLists } = ctx;
  const bindChannels = (
    sessionId: string,
    selectedTypes: ReadonlySet<string> | undefined,
    principal: Parameters<typeof connectionOf>[0],
    self: { subscribe(factory: () => () => void): void },
  ) => {
    const connection = connectionOf(principal);
    if (connection.cloudChat || connection.accountRelay) throw poForbidden('This connection may not make that call.');
    if (!reachable(connection, sessionId)) throw poForbidden(`No session ${sessionId}`);
    let hostOwnerVerified = false;
    const visible = (frameType: string): boolean =>
      (selectedTypes === undefined || selectedTypes.has(frameType)) &&
      (frameType !== 'computer_use_state' || hostOwnerVerified || connection.authorizeComputerUse(sessionId));
    const channelConnection = () => ({
      connectionId: connection.connectionId,
      mediaRegistration: connection.mediaRegistration(sessionId),
      client: connection.client,
      desktopAuthorized: connection.authorizeDesktop(),
      computerUseAuthorized: connection.authorizeComputerUse(sessionId),
      ...(connection.humanActor === undefined ? {} : { humanActor: connection.humanActor }),
      canInteract: (targetSessionId: string) => connection.current() && connection.authorizeInteract(targetSessionId),
      hostOwnerVerified,
      interactiveChannel: connection.interactiveChannel,
      isHostOwner: connection.authorizeHost(),
    });
    const latest = createLiveValue<Record<string, JsonValue>>({});
    let releaseInterest: (() => void) | undefined;
    const stopInterest = (): void => {
      releaseInterest?.();
      releaseInterest = undefined;
    };
    const ensureInterest = (): void => {
      if (releaseInterest !== undefined) return;
      const types =
        selectedTypes === undefined ? undefined : [...selectedTypes].filter((frameType) => visible(frameType));
      if (types !== undefined && types.length === 0) return;
      releaseInterest = hub.acquireChannelInterest?.(sessionId, types);
    };
    const visiblePayloads = (): Record<string, JsonValue> => {
      if (!connection.current() || !reachable(connection, sessionId)) {
        stopInterest();
        return {};
      }
      ensureInterest();
      const payloads: Record<string, JsonValue> = {};
      const conn = channelConnection();
      const allowedTypes =
        selectedTypes === undefined ? undefined : new Set([...selectedTypes].filter((frameType) => visible(frameType)));
      if (allowedTypes !== undefined && allowedTypes.size === 0) return payloads;
      for (const channelFrame of hub.channelFrames(sessionId, conn, allowedTypes))
        if (visible(channelFrame.type)) payloads[channelFrame.type] = channelFrame.payload as JsonValue;
      return payloads;
    };
    // Reserve room for the contract envelope and patch paths. A single large extension
    // must not terminate every channel on this hold. Only size changed payloads on updates.
    const budget = PROTOCOL_LINK_BUFFER_LIMIT.bytes - 64 * 1024;
    const encoder = new TextEncoder();
    const sizes = new Map<string, number>();
    const warned = new Set<string>();
    const measure = (stage: 'bind' | 'refresh' | 'update', type: string, payload: unknown): void => {
      const bytes = payload === undefined ? 0 : encoder.encode(JSON.stringify(payload)).byteLength;
      ctx.onChannelSize?.({ connectionId: connection.connectionId, stage, type, bytes });
      if (payload === undefined) sizes.delete(type);
      else sizes.set(type, bytes + encoder.encode(JSON.stringify(type)).byteLength + 2);
    };
    const publishBounded = (payloads: Record<string, JsonValue>): void => {
      let total = 0;
      for (const bytes of sizes.values()) total += bytes;
      if (total > budget) {
        for (const [type, bytes] of [...sizes].sort((a, b) => b[1] - a[1])) {
          if (total <= budget) break;
          delete payloads[type];
          sizes.delete(type);
          total -= bytes;
          if (!warned.has(type)) {
            warned.add(type);
            ctx.onNotice?.(
              `Channel ${JSON.stringify(type)} omitted (${bytes} bytes): session ${sessionId} exceeds the channel frame budget.`,
            );
          }
        }
      }
      latest.replace(payloads);
    };
    const refreshChannel = (stage: 'bind' | 'refresh' = 'refresh'): void => {
      const payloads = visiblePayloads();
      sizes.clear();
      for (const [type, payload] of Object.entries(payloads)) measure(stage, type, payload);
      publishBounded(payloads);
    };
    // ponytail: a channel keeps only its latest payload; a package that needs every event must carry a sequence.
    self.subscribe(() => {
      const untrackSession = connection.trackSession(sessionId);
      const releaseHold = hub.acquireSessionHold?.(sessionId, 'viewer');
      let subscribed = true;
      let proofRevision = 0;
      // A previous owner check must not authorize a newer projection after access changes.
      const withOwner = (publish: () => void): void => {
        if (!connection.authorizeHostOwner || (selectedTypes && !selectedTypes.has('computer_use_state'))) {
          publish();
          return;
        }
        const revision = ++proofRevision;
        const apply = (verified: boolean): void => {
          if (!subscribed || revision !== proofRevision) return;
          if (hostOwnerVerified !== verified) {
            hostOwnerVerified = verified;
            stopInterest();
            refreshChannel();
          }
          publish();
        };
        void Promise.resolve()
          .then(() => connection.authorizeHostOwner?.())
          .then(
            (result) => apply(result === true),
            () => apply(false),
          );
      };
      const refresh = (): void => withOwner(() => refreshChannel());
      refreshChannel('bind');
      withOwner(() => undefined);
      sessionLists.add(refresh);
      const accepts = (id: string, type: string) =>
        subscribed && id === sessionId && visible(type) && connection.current() && reachable(connection, id);
      connection.channelSubscriptions.add(accepts);
      const stopEvents = hub.onEvent((event) => {
        if (
          event.kind !== 'channel' ||
          event.sessionId !== sessionId ||
          (selectedTypes && !selectedTypes.has(event.frameType))
        )
          return;
        if (event.connectionId !== undefined && event.connectionId !== connection.connectionId) return;
        if (event.deviceId !== undefined && event.deviceId !== connection.client?.deviceId) return;
        const publish = (): void => {
          if (!subscribed || !visible(event.frameType)) return;
          // A nested hub publication may have waited in the event queue across a rotation.
          if (
            event.mediaRegistrationId !== undefined &&
            (connection.mediaRegistration(sessionId)?.registrationId !== event.mediaRegistrationId ||
              !connection.authorizeInteract(sessionId))
          )
            return;
          if (!connection.current() || !reachable(connection, sessionId)) {
            stopInterest();
            sizes.clear();
            latest.replace({});
            return;
          }
          const projected = hub.channelFrameFor?.(sessionId, event.frameType, channelConnection());
          // Payloads are replaced whole, so a shallow copy is enough; a deep clone of every channel per event is not.
          const { [event.frameType]: _previous, ...others } = latest.value;
          const targeted = event.frameType === 'computer_use_state' && event.connectionId !== undefined;
          if (targeted && (!hostOwnerVerified || !connection.interactiveChannel)) return;
          const ephemeral = projected?.deliveryMode === 'targeted_ephemeral';
          if (ephemeral && (!event.connectionId || !event.mediaRegistrationId)) return;
          const payload = projected?.perConnection && !targeted && !ephemeral ? projected.payload : event.payload;
          measure('update', event.frameType, payload);
          publishBounded(payload === undefined ? others : { ...others, [event.frameType]: payload as JsonValue });
        };
        if (event.frameType === 'computer_use_state') withOwner(publish);
        else publish();
      });
      return () => {
        subscribed = false;
        connection.channelSubscriptions.delete(accepts);
        sessionLists.delete(refresh);
        stopEvents();
        stopInterest();
        releaseHold?.();
        untrackSession();
      };
    });
    return {
      latest,
      receive: async ({ type, payload }: { type: string; payload: JsonValue }) => {
        if (selectedTypes !== undefined && !selectedTypes.has(type))
          throw poForbidden('Channel type is outside this selection.');
        const verified = (await connection.authorizeHostOwner?.()) === true;
        if (!connection.current()) throw poForbidden('This connection has closed.');
        if (!connection.authorizeSession(sessionId)) throw poForbidden('This session belongs to Desktop.');
        if (!connection.authorizeInteract(sessionId))
          throw poForbidden('You can view this session, but not act in it.');
        let client = connection.client;
        let forwarded = false;
        if (
          payload !== null &&
          typeof payload === 'object' &&
          !Array.isArray(payload) &&
          'poProtocolForward' in payload
        ) {
          const envelope = payload.poProtocolForward;
          if (
            Object.keys(payload).length !== 1 ||
            typeof envelope !== 'object' ||
            envelope === null ||
            Array.isArray(envelope) ||
            Object.keys(envelope).some((key) => !['payload', 'client'].includes(key)) ||
            !('payload' in envelope) ||
            JSON.stringify(envelope).length > 8 * 1024 * 1024
          )
            throw new Error('Invalid forwarded channel frame.');
          const parsed = poClientMetadataFrom({ preface: { poClient: envelope.client } });
          if ('client' in envelope && parsed.status !== 'ok') throw new Error('Invalid forwarded client metadata.');
          client = parsed.status === 'ok' ? parsed.metadata : undefined;
          forwarded = true;
          payload = envelope.payload;
        }
        hub.receiveChannel(
          sessionId,
          type,
          payload,
          connection.connectionId,
          connection.authorizeDesktop(),
          connection.authorizeComputerUse(sessionId),
          client,
          verified,
          connection.interactiveChannel,
          // A forwarding link cannot attest the downstream viewer's media identity.
          forwarded ? undefined : connection.mediaRegistration(sessionId),
        );
      },
    };
  };

  server.serve(PoChannelsContract, ({ sessionId }, principal, self) =>
    bindChannels(sessionId, undefined, principal, self),
  );

  server.serve(PoChannelsSelectContract, ({ sessionId, types }, principal, self) =>
    bindChannels(sessionId, new Set(types), principal, self),
  );
}

const RELAY_METHODS = new Set([...CLOUD_CHAT_METHODS, 'removeQueued', 'promoteQueued', 'resumeQueue', 'clearQueue']);

export function serveSessionBindings(ctx: HeadlessServeContext): () => void {
  const { hub, server, connectionOf, reachable, dormantSessions, threads } = ctx;
  serveHeadlessCollaboration(ctx);
  return serveAgentSessions(server, {
    resolve(sessionId, principal): AgentSessionBinding | undefined {
      const connection = connectionOf(principal);
      const session = hub.session(sessionId);
      if (!session || !reachable(connection, session.id)) return undefined;
      const untrackSession = connection.trackSession(sessionId);
      const sameHost = () => hub.session(session.id)?.host === session.host;
      const permitted = () => sameHost() && reachable(connection, session.id);
      const interactive = () => connection.authorizeInteract(session.id);
      const methods = connection.accountRelay ? RELAY_METHODS : connection.cloudChat ? CLOUD_CHAT_METHODS : undefined;
      // A mirror of a session another host runs forwards there; keyed by its host object, never by session id.
      const forward = session.host.agentSession;
      if (forward !== undefined)
        return {
          generation: generationOf(session.host),
          exited: session.host.runtime.exited,
          permitted,
          interactive,
          onRelease: untrackSession,
          ...(methods === undefined ? {} : { methods }),
          internalContainerBridge: connection.internalContainerBridge,
          forward,
        };
      return {
        ...(connection.humanActor === undefined ? {} : { humanActor: connection.humanActor }),
        receiptOwnerHostId: connection.receiptOwnerHostId,
        mediaRegistration: () => connection.mediaRegistration(sessionId),
        isActorCurrent: (actor) => connection.isActorCurrent?.(actor, sessionId) ?? false,
        ...(connection.client === undefined ? {} : { client: connection.client }),
        allowProfileHandoff: session.host.allowProfileHandoff,
        authorizeSessionOwner: connection.authorizeSessionOwner && (() => connection.authorizeSessionOwner!(sessionId)),
        authorizeHostOwner: connection.authorizeHostOwner && (() => connection.authorizeHostOwner!()),
        personalSession: async () => (await connection.collaborationAudience?.(sessionId))?.hostMode === 'personal',
        generation: generationOf(session.host),
        exited: session.host.runtime.exited,
        permitted,
        interactive,
        onRelease: untrackSession,
        // Bound to this connection: a mention grants only sessions this person may reach and act in.
        onPersonMessage: (text) => {
          if (connection.accountRelay && text.trimStart().startsWith('/')) throw poForbidden('Command unavailable.');
          if (!permitted() || !interactive()) return;
          hub.grantMentionedSessions?.(session.id, text, (target) => {
            const stopped = dormantSessions().find((record) => record.sessionId === target);
            const placed =
              hub.session(target) !== undefined
                ? reachable(connection, target)
                : stopped !== undefined && permitsDormant(connection.mount, stopped);
            return placed && connection.authorizeSession(target) && connection.authorizeInteract(target);
          });
        },
        ...(methods === undefined ? {} : { methods }),
        options: {
          runtime: session.host.runtime,
          translate: session.host.translate,
          onPresentationFrame: (listen) => {
            const releaseHold = hub.acquireSessionHold?.(session.id, 'viewer');
            const stop = session.host.onPresentationFrame((frame) => {
              // The core outlives its first viewer. Each subscriber gates publication in agentSessionServe.
              if (sameHost()) listen(frame);
            });
            return () => {
              stop();
              releaseHold?.();
            };
          },
          respondToExtensionUi: (frame) => {
            // live(ctx) checks the caller's interaction grant before these synchronous shared callbacks.
            if (!sameHost()) throw poForbidden('Session unavailable.');
            return session.host.respondToExtensionUi(frame);
          },
          readThreadTranscript: (threadId, request, readContext) => {
            // read(ctx) authorizes the calling binding, not the socket that first opened this shared core.
            if (!sameHost()) throw poForbidden('Session unavailable.');
            return threads.readPage(session.id, threadId, request, readContext);
          },
          onDeviceTimeZone: (timeZone) => {
            if (sameHost()) session.host.setDeviceTimeZone?.(timeZone);
          },
          onDeviceLocale: (locale) => {
            if (sameHost()) session.host.setDeviceLocale?.(locale);
          },
          onDeviceColorScheme: (scheme) => {
            if (sameHost()) session.host.setDeviceColorScheme?.(scheme);
          },
          sessionId: session.id,
          sessionName: session.name,
          cwd: session.cwd,
          telemetry: ctx.telemetry,
        },
      };
    },
  });
}
