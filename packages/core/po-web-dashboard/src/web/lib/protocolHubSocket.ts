import { poPluginMountToWire, type PoPluginCall } from '@agimon-ai/po-core/pluginProtocol';
import {
  isPoProtocolError,
  isUpdateRequired,
  PoChannelsContract,
  PoChannelsSelectContract,
  PoHubAccessContract,
  PoHubAssistantSettingsContract,
  PoHubContract,
  PoHubLifecycleContract,
  PoHubNotificationsContract,
  PoHubRevisionsContract,
  PoThreadContract,
  type ChannelsRef,
  type ChannelsSelectRef,
  type HomeRequest,
  type HomeSnapshot,
  type HubAssistantSettingsRef,
  type HubRef,
  type HubLifecycleSnapshot,
  type HubSessionView,
  type HubWorkspaceView,
  type PoRefStatus,
  type ProtocolClient,
} from '@agimon-ai/po-core/sessionProtocol';
import { hostRevisionTopic, setHubRevisions, workspaceRevisionTopic } from '@agimon-ai/po-core/web';

import { dashboardLogger } from './dashboardLogger';
import { localHostId, qualifyHostId } from './hostIdentity';
import { createReconnectSupervisor, watchReconnectPause, type ReconnectPhase } from './reconnectSupervisor';

type Frame = Record<string, unknown>;
// A replaced socket must not restore rights or clear the replacement's current rights.
const accessOwners = new Map<string, object>();
const lifecycleOwners = new Map<string, object>();
const assistantSettingsOwners = new Map<string, object>();
const hubAccessOwnerListeners = new Set<(hostId: string | undefined) => void>();

export type HubAssistantSettingsEntry = NonNullable<HubAssistantSettingsRef['settings']['value']>[string];

/** Notifies subscribers whenever a host's access owner is installed or released (never on disconnect or rights updates). */
export function subscribeHubAccessOwnerChange(listener: (hostId: string | undefined) => void): () => void {
  hubAccessOwnerListeners.add(listener);
  return () => hubAccessOwnerListeners.delete(listener);
}

function notifyHubAccessOwnerChanged(hostId: string | undefined): void {
  for (const listener of hubAccessOwnerListeners) listener(hostId);
}

const hubConnectionOwners = new Map<string | undefined, { phase?: ReconnectPhase }>();

export function hubReconnectPhase(hostId?: string): ReconnectPhase {
  return hubConnectionOwners.get(hostId)?.phase ?? 'offline_needs_check';
}
const LOCAL_SESSION_ID = /^[A-Za-z0-9_-]+$/u;
type NetworkDelivery = { id: string; from: string; to: string };
const deliveryListeners = new Set<(delivery: NetworkDelivery) => void>();

/** Live endpoint identities only, in the same host namespace as dashboard sessions. */
export function subscribeNetworkDeliveries(listener: (delivery: NetworkDelivery) => void): () => void {
  deliveryListeners.add(listener);
  return () => deliveryListeners.delete(listener);
}

const hubConnectionListeners = new Set<(hostId: string | undefined, connected: boolean) => void>();

let selectiveActivityEnabled = true;

/** Independent rollback switch for visibility-gated po.channels.select@1 holds. */
export function setSelectiveActivityEnabled(enabled: boolean): void {
  selectiveActivityEnabled = enabled;
}

export function subscribeHubConnection(listener: (hostId: string | undefined, connected: boolean) => void): () => void {
  hubConnectionListeners.add(listener);
  return () => hubConnectionListeners.delete(listener);
}

export interface SessionSocket {
  /** Holds the extension channels of exactly these sessions. */
  watchSessions(sessionIds: Iterable<string>): void;
  /** Holds visibility-gated selective channel types via `po.channels.select@1` (falls back only on explicit unsupported). */
  watchSelectedChannels?(selections: ReadonlyMap<string, readonly string[]>): void;
  /** Follows one child thread until the returned function is called. */
  watchThread(sessionId: string, threadId: string): () => void;
  /** Sends one extension channel frame `{ type, sessionId, payload }` to its session. */
  send(frame: object): void;
  invokePlugin(call: PoPluginCall, signal?: AbortSignal): Promise<unknown>;
  readHome(request: HomeRequest, signal?: AbortSignal): Promise<HomeSnapshot>;
  /** Sends an authenticated in-app delivery acknowledgement for cross-device push suppression. */
  ackNotificationDelivery?(sessionId: string, eventKey: string): void;
  close(): void;
}

type WireHubSessionView = HubSessionView & { backgroundWorkUnknown?: true };
/** Client-decoded hub session row: maps po.hub@1 `backgroundWorkUnknown: true` back to `backgroundWorkActive: null`. */
export type DecodedHubSessionView = Omit<WireHubSessionView, 'backgroundWorkActive' | 'backgroundWorkUnknown'> & {
  backgroundWorkActive?: boolean | null;
};

export interface SessionSocketHandlers {
  onSessions(sessions: DecodedHubSessionView[]): void;
  onWorkspaces(workspaces: HubWorkspaceView[]): void;
  /** Caller-specific rights, already qualified to this connection's host. Empty means unknown, not writable. */
  onAccess?(interact: Readonly<Record<string, boolean>>): void;
  /** Optional startup projection. Empty means unavailable, including on older servers. */
  onLifecycle?(sessions: Readonly<Record<string, HubLifecycleSnapshot>>): void;
  /** Authorized host-scoped assistant settings, already qualified to this connection's host. */
  onAssistantSettings?(settings: Readonly<Record<string, HubAssistantSettingsEntry>>): void;
  /** A notification entry or agent dialog of any visible session, delivered once. */
  onNotice(sessionId: string, frame: Frame): void;
  /** An extension channel frame `{ type, sessionId, payload }` of a watched session. */
  onChannel(frame: Frame): void;
  onThreadFrame(sessionId: string, threadId: string, frame: Frame): void;
  onReconnectPhase?(phase: ReconnectPhase): void;
  onOpen(): void;
  onClose(): void;
  /** A global or workspace plugin composition changed on the server; not heard for the value a fresh hold opens with. */
  onCompositions?(): void;
  /** The server needs newer client code. Heard once, after `onClose`; the socket never reconnects. */
  onUpdateRequired?(): void;
}

function transientRefusal(error: unknown): boolean {
  return isPoProtocolError(error) && ['unavailable', 'superseded', 'upgrade_conflict'].includes(error.code);
}

interface Held {
  readonly error: unknown;
  onStatus(listener: (status: PoRefStatus) => void): () => void;
  release(): void;
}

/**
 * Holds one object until the returned function is called. A reference the server forced
 * away after it was live (a Desktop claim) is held again. Transient refusals retry with backoff; permanent refusals stay released.
 * A refusal because this code is older than the server's stops the whole client instead.
 * Before the first link a hold has no route and is refused for good, so it waits for the link.
 */
function keep<R extends Held>(client: ProtocolClient, hold: () => R, attach: (ref: R) => () => void): () => void {
  let released = false;
  const backoff = createReconnectSupervisor({
    attempt: () => {
      if (!released && !client.updateRequired) take();
    },
  });
  let detach = (): void => undefined;
  const take = (): void => {
    if (!client.connected) {
      const stop = client.onConnectionStateChange(({ state }) => {
        if (state !== 'connected') return;
        stop();
        if (!released) take();
      });
      detach = stop;
      return;
    }
    const ref = hold();
    let live = false;
    const stopAttach = attach(ref);
    const stopStatus = ref.onStatus((status) => {
      if (status === 'live') {
        live = true;
        backoff.succeeded();
      }
      if (status !== 'gone' || released) return;
      detach();
      if (isUpdateRequired(ref.error)) {
        backoff.updateRequired();
        client.reportError(ref.error);
      } else if (transientRefusal(ref.error)) backoff.schedule();
      else if (live && ref.error === undefined) take();
    });
    detach = () => {
      stopStatus();
      stopAttach();
      ref.release();
    };
  };
  // A new link needs fresh objects even when the old references never leave live.
  const stopConnection = client.onConnectionStateChange(({ state }) => {
    if (state === 'update_required') backoff.updateRequired();
    if (state !== 'disconnected' || released || client.updateRequired) return;
    backoff.cancel();
    detach();
    take();
  });
  take();
  return () => {
    released = true;
    backoff.dispose();
    stopConnection();
    detach();
  };
}

/** Caller-specific rights for a host connection, shared by sealed and cookie-admitted clients. */
export function watchHubAccess(
  client: ProtocolClient,
  onAccess: (rights: Readonly<Record<string, boolean>>) => void,
  hostId?: string,
): () => void {
  const accessKey = hostId ?? '';
  const accessOwner = {};
  accessOwners.set(accessKey, accessOwner);
  notifyHubAccessOwnerChanged(hostId);
  const access = (rights: Readonly<Record<string, boolean>>) => {
    if (accessOwners.get(accessKey) === accessOwner) onAccess(rights);
  };
  access({});
  const release = keep(
    client,
    () => client.hold(PoHubAccessContract, {}),
    (ref) => {
      let live = false;
      const publish = (rights: Readonly<Record<string, boolean>> | undefined) => {
        if (live && client.connected && rights)
          access(
            Object.fromEntries(
              Object.entries(rights).map(([id, allowed]) => [
                hostId === undefined ? id : qualifyHostId(hostId, id),
                allowed,
              ]),
            ),
          );
      };
      const stop = ref.interact.subscribe(publish);
      const stopStatus = ref.onStatus((status) => {
        live = client.connected && status === 'live';
        if (live) publish(ref.interact.value);
        else access({});
      });
      const stopConnection = client.onConnectionStateChange(({ state }) => {
        if (state === 'connected') return;
        live = false;
        access({});
      });
      return () => {
        live = false;
        stop();
        stopStatus();
        stopConnection();
        access({});
      };
    },
  );
  return () => {
    release();
    if (accessOwners.get(accessKey) === accessOwner) {
      accessOwners.delete(accessKey);
      notifyHubAccessOwnerChanged(hostId);
    }
  };
}

/** Optional lifecycle snapshots for a host connection, shared by sealed and cookie-admitted clients. */
export function watchHubLifecycle(
  client: ProtocolClient,
  onLifecycle: (snapshots: Readonly<Record<string, HubLifecycleSnapshot>>) => void,
  hostId?: string,
): () => void {
  const key = hostId ?? '';
  const owner = {};
  lifecycleOwners.set(key, owner);
  const publishCurrent = (snapshots: Readonly<Record<string, HubLifecycleSnapshot>>) => {
    if (lifecycleOwners.get(key) === owner) onLifecycle(snapshots);
  };
  publishCurrent({});
  const release = keep(
    client,
    () => client.hold(PoHubLifecycleContract, {}),
    (ref) => {
      let live = false;
      const publish = (snapshots: Readonly<Record<string, HubLifecycleSnapshot>> | undefined) => {
        if (live && client.connected && snapshots)
          publishCurrent(
            Object.fromEntries(
              Object.entries(snapshots).map(([id, snapshot]) => [
                hostId === undefined ? id : qualifyHostId(hostId, id),
                {
                  ...snapshot,
                  sessionId: hostId === undefined ? snapshot.sessionId : qualifyHostId(hostId, snapshot.sessionId),
                },
              ]),
            ),
          );
      };
      const stop = ref.sessions.subscribe(publish);
      const stopStatus = ref.onStatus((status) => {
        live = client.connected && status === 'live';
        if (live) publish(ref.sessions.value);
        else publishCurrent({});
      });
      const stopConnection = client.onConnectionStateChange(({ state }) => {
        if (state === 'connected') return;
        live = false;
        publishCurrent({});
      });
      return () => {
        live = false;
        stop();
        stopStatus();
        stopConnection();
        publishCurrent({});
      };
    },
  );
  return () => {
    release();
    if (lifecycleOwners.get(key) === owner) lifecycleOwners.delete(key);
  };
}

/** Authorized assistant settings for a host connection, shared by local and paired clients. */
export function watchHubAssistantSettings(
  client: ProtocolClient,
  onAssistantSettings: (settings: Readonly<Record<string, HubAssistantSettingsEntry>>) => void,
  hostId?: string,
): () => void {
  const key = hostId ?? '';
  const owner = {};
  assistantSettingsOwners.set(key, owner);
  const publishCurrent = (settings: Readonly<Record<string, HubAssistantSettingsEntry>>) => {
    if (assistantSettingsOwners.get(key) === owner) onAssistantSettings(settings);
  };
  publishCurrent({});
  const release = keep(
    client,
    () => client.hold(PoHubAssistantSettingsContract, {}),
    (ref) => {
      let live = false;
      const publish = (settings: Readonly<Record<string, HubAssistantSettingsEntry>> | undefined) => {
        if (live && client.connected)
          publishCurrent(
            Object.fromEntries(
              Object.entries(settings ?? {}).map(([id, entry]) => [
                hostId === undefined ? id : qualifyHostId(hostId, id),
                entry,
              ]),
            ),
          );
      };
      const stop = ref.settings.subscribe(publish);
      const stopStatus = ref.onStatus((status) => {
        live = client.connected && status === 'live';
        if (live) publish(ref.settings.value);
        else publishCurrent({});
      });
      const stopConnection = client.onConnectionStateChange(({ state }) => {
        if (state === 'connected') return;
        live = false;
        publishCurrent({});
      });
      return () => {
        live = false;
        stop();
        stopStatus();
        stopConnection();
        publishCurrent({});
      };
    },
  );
  return () => {
    release();
    if (assistantSettingsOwners.get(key) === owner) assistantSettingsOwners.delete(key);
  };
}
/** Hub, channels and threads over the page's one protocol connection; references survive reconnects. */
export function createProtocolHubSocket(
  client: ProtocolClient,
  handlers: SessionSocketHandlers,
  hostId?: string,
): SessionSocket {
  const qualify = (id: string): string => (hostId === undefined ? id : qualifyHostId(hostId, id));
  const local = (id: string): string => (hostId === undefined ? id : localHostId(hostId, id));
  let hub: HubRef | undefined;
  let updateRequired = false;
  const owner: { phase?: ReconnectPhase } = {};
  hubConnectionOwners.set(hostId, owner);
  let phase: ReconnectPhase = 'reconnecting';
  let paused = false;
  const setPhase = (next: ReconnectPhase) => {
    phase = next;
    const visible = paused ? 'paused_background' : phase;
    if (hubConnectionOwners.get(hostId) !== owner || owner.phase === visible) return;
    owner.phase = visible;
    handlers.onReconnectPhase?.(visible);
  };
  const stopPause = watchReconnectPause((background) => {
    paused = background;
    setPhase(phase);
  });
  const notifyConnection = (connected: boolean) => {
    if (hubConnectionOwners.get(hostId) === owner)
      for (const listener of hubConnectionListeners) listener(hostId, connected);
  };
  let connectionClosed = false;
  const closeConnection = () => {
    if (connectionClosed) return;
    connectionClosed = true;
    notifyConnection(false);
    handlers.onClose();
  };
  const acknowledged = new Set<string>();
  const releaseHub = keep(
    client,
    () => client.hold(PoHubContract, {}),
    (ref) => {
      hub = ref;
      let compositions: string | undefined;
      let seenLive = false;
      const emitSessions = (sessions: typeof ref.sessions.value) => {
        if (!sessions) return;
        handlers.onSessions(
          Object.values(sessions).map((session) => {
            const view: WireHubSessionView = session;
            const { backgroundWorkUnknown, backgroundWorkActive, ...rest } = view;
            return {
              ...rest,
              ...(backgroundWorkUnknown === true
                ? { backgroundWorkActive: null }
                : backgroundWorkActive === undefined
                  ? {}
                  : { backgroundWorkActive }),
              id: qualify(view.id),
              ...(view.workspaceId === undefined ? {} : { workspaceId: qualify(view.workspaceId) }),
              ...(view.parentSessionId === undefined ? {} : { parentSessionId: qualify(view.parentSessionId) }),
            };
          }),
        );
      };
      const stops = [
        ref.sessions.subscribe(emitSessions),
        ref.workspaces.subscribe((workspaces) => {
          if (workspaces)
            handlers.onWorkspaces(
              Object.values(workspaces).map((workspace) => ({ ...workspace, id: qualify(workspace.id) })),
            );
        }),
        ref.pending.subscribe((notices) => {
          if (!notices) return;
          const current = new Set(notices.map((notice) => notice.id));
          for (const id of acknowledged) if (!current.has(id)) acknowledged.delete(id);
          for (const notice of notices) {
            if (acknowledged.has(notice.id)) continue;
            acknowledged.add(notice.id);
            if (notice.frame.type === 'po/network-delivery') {
              const { from } = notice.frame;
              const to = notice.sessionId;
              const sessions = ref.sessions.value;
              if (
                phase === 'connected' &&
                hubConnectionOwners.get(hostId) === owner &&
                typeof from === 'string' &&
                from !== to &&
                LOCAL_SESSION_ID.test(from) &&
                LOCAL_SESSION_ID.test(to) &&
                sessions?.[from]?.id === from &&
                sessions[to]?.id === to
              ) {
                const delivery = { id: notice.id, from: qualify(from), to: qualify(to) };
                for (const listener of deliveryListeners) {
                  try {
                    listener(delivery);
                  } catch (error) {
                    client.reportError(error);
                  }
                }
              }
            } else handlers.onNotice(qualify(notice.sessionId), notice.frame);
            // A stale client stops for good; any other failed ack leaves the notice pending on the server,
            // which delivers it again on the next page load.
            void ref.ackNotice({ id: notice.id }).catch((error: unknown) => client.reportError(error));
          }
        }),
        ref.compositions.subscribe((revisions) => {
          if (!revisions) return;
          const next = JSON.stringify(revisions);
          if (compositions !== undefined && compositions !== next) handlers.onCompositions?.();
          compositions = next;
        }),
        ref.onStatus((status) => {
          if (updateRequired) return;
          if (status === 'live') {
            const returning = seenLive;
            seenLive = true;
            setPhase('connected');
            connectionClosed = false;
            handlers.onOpen();
            notifyConnection(true);
            if (returning) emitSessions(ref.sessions.value);
          } else if (status === 'loading' || status === 'gone') {
            if (status === 'loading' || (seenLive && ref.error === undefined) || transientRefusal(ref.error))
              setPhase('reconnecting');
            else if (isPoProtocolError(ref.error) && ref.error.code === 'unauthorized') setPhase('reauth_required');
            else setPhase('offline_needs_check');
            closeConnection();
          }
        }),
      ];
      return () => {
        if (hub === ref) hub = undefined;
        for (const stop of stops) stop();
      };
    },
  );
  // Revision topics push "fetch again" instead of every view polling. The workspace ids inside topics are
  // qualified like every other id here, so a phone holding several hosts keeps them apart.
  const releaseRevisions = keep(
    client,
    () => client.hold(PoHubRevisionsContract, {}),
    (ref) =>
      ref.revisions.subscribe((revisions) => {
        if (!revisions) return;
        const topics: Record<string, number> = {};
        for (const [topic, value] of Object.entries(revisions)) {
          // Host topics are namespaced by the connected host.
          if (topic.startsWith('host:')) topics[hostRevisionTopic(topic.slice(5), hostId)] = value;
          else if (topic.startsWith('workspace:')) {
            const rest = topic.slice(10);
            const split = rest.indexOf(':');
            if (split > 0) topics[workspaceRevisionTopic(qualify(rest.slice(0, split)), rest.slice(split + 1))] = value;
          }
        }
        setHubRevisions(hostId ?? '', topics);
      }),
  );

  const releaseAccess = watchHubAccess(client, (rights) => handlers.onAccess?.(rights), hostId);
  const releaseLifecycle = watchHubLifecycle(client, (sessions) => handlers.onLifecycle?.(sessions), hostId);
  const releaseAssistantSettings = watchHubAssistantSettings(
    client,
    (settings) => handlers.onAssistantSettings?.(settings),
    hostId,
  );
  const channels = new Map<string, { ref: ChannelsRef | undefined; release: () => void }>();
  // The client closes its link after this; the hub's own close is folded into this one.
  const stopUpdateWatch = client.onConnectionStateChange(({ state }) => {
    if (updateRequired) return;
    if (state === 'disconnected') {
      if (phase !== 'reauth_required') setPhase('reconnecting');
      closeConnection();
    } else if (state === 'connected' && phase !== 'connected') setPhase('reconnecting');
    else if (state === 'update_required') {
      updateRequired = true;
      setPhase('offline_needs_check');
      closeConnection();
      handlers.onUpdateRequired?.();
    }
  });
  const subscribeChannels = (sessionId: string, ref: ChannelsRef | ChannelsSelectRef) => {
    let previous: Record<string, unknown> = {};
    return ref.latest.subscribe((latest) => {
      if (!latest) return;
      for (const type of Object.keys(previous))
        if (!Object.hasOwn(latest, type))
          handlers.onChannel({ type, sessionId: qualify(sessionId), payload: undefined });
      for (const [type, payload] of Object.entries(latest))
        if (previous[type] !== payload) handlers.onChannel({ type, sessionId: qualify(sessionId), payload });
      previous = latest;
    });
  };
  const watchChannels = (sessionId: string) => {
    const entry: { ref: ChannelsRef | undefined; release: () => void } = { ref: undefined, release: () => undefined };
    entry.release = keep(
      client,
      () => client.hold(PoChannelsContract, { sessionId }),
      (ref) => {
        entry.ref = ref;
        const stop = subscribeChannels(sessionId, ref);
        return () => {
          if (entry.ref === ref) entry.ref = undefined;
          stop();
        };
      },
    );
    return entry;
  };

  const selectedChannels = new Map<
    string,
    { key: string; ref: ChannelsSelectRef | ChannelsRef | undefined; release: () => void }
  >();
  let selectUnsupported = false;

  const watchSelected = (sessionId: string, types: readonly string[]) => {
    const key = types.join('\u0000');
    const entry: { key: string; ref: ChannelsSelectRef | ChannelsRef | undefined; release: () => void } = {
      key,
      ref: undefined,
      release: () => undefined,
    };
    const bindRef = (ref: ChannelsSelectRef | ChannelsRef) => {
      entry.ref = ref;
      const stop = subscribeChannels(sessionId, ref);
      return () => {
        if (entry.ref === ref) entry.ref = undefined;
        stop();
      };
    };
    if (selectUnsupported || !selectiveActivityEnabled) {
      entry.release = keep(client, () => client.hold(PoChannelsContract, { sessionId }), bindRef);
      return entry;
    }
    let released = false;
    let fallbackRelease: (() => void) | undefined;
    const stopPrimary = keep(
      client,
      () => client.hold(PoChannelsSelectContract, { sessionId, types: [...types] }),
      (ref) => {
        const stopLatest = bindRef(ref);
        const stopStatus = ref.onStatus((status) => {
          if (released || status !== 'gone' || selectUnsupported) return;
          const error = (ref as { error?: unknown }).error;
          if (isPoProtocolError(error) && error.code === 'not_found') {
            selectUnsupported = true;
            fallbackRelease = keep(client, () => client.hold(PoChannelsContract, { sessionId }), bindRef);
          }
        });
        return () => {
          stopStatus();
          stopLatest();
        };
      },
    );
    entry.release = () => {
      released = true;
      stopPrimary();
      fallbackRelease?.();
    };
    return entry;
  };

  return {
    watchSessions(sessionIds) {
      const wanted = new Set(Array.from(sessionIds, local));
      for (const [sessionId, entry] of channels) {
        if (wanted.has(sessionId)) continue;
        channels.delete(sessionId);
        entry.release();
      }
      for (const sessionId of wanted) if (!channels.has(sessionId)) channels.set(sessionId, watchChannels(sessionId));
    },
    watchSelectedChannels(selections) {
      const wanted = new Map<string, readonly string[]>();
      for (const [rawSessionId, types] of selections) {
        const canonical = [...new Set(types.filter((type) => type.length > 0))].sort();
        if (canonical.length === 0) continue;
        wanted.set(local(rawSessionId), canonical);
      }
      for (const [sessionId, entry] of selectedChannels) {
        const nextTypes = wanted.get(sessionId);
        if (nextTypes !== undefined && entry.key === nextTypes.join('\u0000')) continue;
        selectedChannels.delete(sessionId);
        entry.release();
      }
      for (const [sessionId, types] of wanted) {
        if (!selectedChannels.has(sessionId)) selectedChannels.set(sessionId, watchSelected(sessionId, types));
      }
    },
    watchThread(sessionId, threadId) {
      sessionId = local(sessionId);
      return keep(
        client,
        () => client.hold(PoThreadContract, { sessionId, threadId }),
        (ref) => {
          let active = true;
          const stop = ref.frame.subscribe((frame) => {
            if (active && frame) handlers.onThreadFrame(qualify(sessionId), threadId, frame);
          });
          return () => {
            active = false;
            stop();
          };
        },
      );
    },
    send(frame) {
      const { type, sessionId, payload } = frame as { type?: unknown; sessionId?: unknown; payload?: unknown };
      if (typeof type !== 'string' || typeof sessionId !== 'string') return;
      const wireSessionId = local(sessionId);
      const watched = channels.get(wireSessionId)?.ref;
      if (watched !== undefined) {
        // send() is fire-and-forget for the UI: a stale client stops for good, any other failure drops this one frame.
        void watched.receive({ type, payload: payload as never }).catch((error: unknown) => client.reportError(error));
        return;
      }
      // An unwatched session's channel is held just for this one frame.
      const ref = client.hold(PoChannelsContract, { sessionId: wireSessionId });
      void ref
        .receive({ type, payload: payload as never })
        .catch((error: unknown) => client.reportError(error))
        .finally(() => ref.release());
    },
    async invokePlugin(call, signal) {
      if (!hub) throw new Error('The hub protocol is not connected.');
      const mount =
        call.mount.scope === 'host'
          ? poPluginMountToWire(call.mount)
          : call.mount.scope === 'workspace'
            ? { ...call.mount, workspaceId: local(call.mount.workspaceId) }
            : { ...call.mount, sessionId: local(call.mount.sessionId) };
      signal?.throwIfAborted();
      const payload = { ...call, mount };
      return signal === undefined ? hub.invoke(payload) : hub.invoke(payload, { signal });
    },
    async readHome(request, signal) {
      if (!hub) throw new Error('The hub protocol is not connected.');
      signal?.throwIfAborted();
      const payload = {
        ...request,
        ...(request.workspaceId === undefined ? {} : { workspaceId: local(request.workspaceId) }),
      };
      const result = await (signal === undefined ? hub.readHome(payload) : hub.readHome(payload, { signal }));
      signal?.throwIfAborted();
      if (hostId === undefined) return result;
      const qualifyItem = <T extends { sessionId: string; workspaceId?: string }>(item: T): T => ({
        ...item,
        sessionId: qualify(item.sessionId),
        ...(item.workspaceId === undefined ? {} : { workspaceId: qualify(item.workspaceId) }),
      });
      return {
        ...result,
        sources: result.sources.map((source) => ({
          ...source,
          ...(source.workspaceId === undefined ? {} : { workspaceId: qualify(source.workspaceId) }),
        })),
        items: result.items.map(qualifyItem),
        ...(result.recent === undefined ? {} : { recent: result.recent.map(qualifyItem) }),
      };
    },
    ackNotificationDelivery(sessionId, eventKey) {
      if (!eventKey.trim()) return;
      const wireSessionId = local(sessionId);
      const ref = client.hold(PoHubNotificationsContract, {});
      void ref
        .ackNotificationDelivery({ sessionId: wireSessionId, eventKey })
        .catch((error: unknown) => {
          dashboardLogger.warn('Notification delivery acknowledgement unavailable.', { error });
        })
        .finally(() => ref.release());
    },
    close() {
      stopPause();
      paused = false;
      setPhase('offline_needs_check');
      notifyConnection(false);
      if (hubConnectionOwners.get(hostId) === owner) hubConnectionOwners.delete(hostId);
      stopUpdateWatch();
      for (const entry of channels.values()) entry.release();
      channels.clear();
      for (const entry of selectedChannels.values()) entry.release();
      selectedChannels.clear();
      releaseHub();
      releaseRevisions();
      releaseAccess();
      releaseLifecycle();
      releaseAssistantSettings();
    },
  };
}
