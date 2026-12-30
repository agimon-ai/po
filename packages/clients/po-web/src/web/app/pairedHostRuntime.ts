import {
  applySessionsSnapshot,
  applySessionAssistantSettings,
  applySessionInteractions,
  applySessionLifecycleSnapshot,
  applyWorkspacesSnapshot,
  applyThreadFrame,
  applyThreadTranscriptFrame,
  bindHostTransport,
  connectRefusal,
  createCloudHub,
  createProtocolHubSocket,
  createProtocolLink,
  dispatchChannelFrame,
  dispatchHeldSessionChannel,
  markSocketClosed,
  pairedHosts,
  onPairedHostsChanged,
  connectPairedHost,
  forgetPairedHost,
  readHostPairing,
  hostPairingStorageKey,
  sealedHttpSession,
  setWorkspaceHostLabel,
  splitHostId,
  sessionsStore,
  threadStoreKey,
  type PairedHost,
} from '@agimon-ai/po-web-dashboard';
import { bindBrowserTransport } from '@agimon-ai/po-web-security/browser';

import { currentClientMetadata } from '../lib/clientIdentity';
import { clientLogger } from '../lib/clientLogger';
import { readRemoteWebCompositions, type RemoteWebCompositions } from '../lib/pluginRuntime';
import { startProtocolRuntime, type TranscriptHandoff } from './protocolRuntime';

/** Each named host keeps its own protocol socket, sealed HTTP capability and namespaced stores. */
export function startPairedHostRuntime(options: {
  onFrame: Parameters<typeof startProtocolRuntime>[1];
  onToolFrame: Parameters<typeof startProtocolRuntime>[2];
  onNotice: (sessionId: string, frame: Record<string, unknown>) => void;
  onConnectivity?: (id: string, status: 'connected' | 'reconnecting' | 'offline') => void;
  beginInventory?: typeof import('../lib/pluginRuntime').beginHostInventoryRequest;
  onDisconnect?: (hostId: string) => void;
  onChanged: () => void;
  onRemoved?: (sessionId: string) => void;
}) {
  const running = new Map<
    string,
    {
      entry: PairedHost;
      focus(id: string | null, handoff?: TranscriptHandoff): void;
      watchSessions(ids: readonly string[]): void;
      watchSelectedChannels(selections: ReadonlyMap<string, readonly string[]>): void;
      stop(): void;
      compositions?: RemoteWebCompositions;
    }
  >();
  let stopped = false;
  const lifetime = new AbortController();
  let focused: string | null = null;
  let restoring = false;
  const sync = () => {
    if (stopped) return;
    const entries = pairedHosts();
    for (const [id, runtime] of running) {
      if (entries.some((entry) => entry === runtime.entry)) continue;
      runtime.stop();
      running.delete(id);
      for (const key of Object.keys(sessionsStore.state.byId))
        if (splitHostId(key)?.hostId === id) options.onRemoved?.(key);
      applySessionsSnapshot({ sessions: [] }, id);
      applyWorkspacesSnapshot({ workspaces: [] }, id);
    }
    for (const entry of entries) {
      const id = entry.grant.hostId;
      if (running.has(id)) continue;
      let disposed = false;
      options.onConnectivity?.(id, 'reconnecting');
      let listing = false;
      let poll: ReturnType<typeof setInterval> | undefined;
      const stopPolling = () => {
        clearInterval(poll);
        poll = undefined;
      };
      const controller = new AbortController();
      const hub = createCloudHub({
        hostId: id,
        origin: '',
        fetch: (path, init) => entry.channels.http.fetch(path, init),
      });
      const list = async () => {
        if (listing || disposed) return;
        listing = true;
        try {
          const snapshot = await hub.list(controller.signal);
          if (disposed) return;
          const present = new Set(snapshot.sessions.map((session) => session.id));
          for (const key of Object.keys(sessionsStore.state.byId))
            if (splitHostId(key)?.hostId === id && !present.has(key)) options.onRemoved?.(key);
          applyWorkspacesSnapshot({ workspaces: snapshot.workspaces }, id);
          applySessionsSnapshot({ sessions: snapshot.sessions }, id);
        } catch (error: unknown) {
          if (!disposed) {
            clientLogger.warn('Paired host directory list failed:', error);
            markSocketClosed(id);
          }
        } finally {
          listing = false;
        }
      };
      const prefix = `/hosts/${entry.host.hostKey}`;
      const socketUrl = `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}${prefix}/api/ws`;
      const protocol = startProtocolRuntime(window.location, options.onFrame, options.onToolFrame, {
        hostId: id,
        openLink: createProtocolLink(socketUrl, entry.channels.protocol, { current: currentClientMetadata }),
        accessDenied: async () =>
          connectRefusal(
            'paired/hub',
            (
              await entry.channels.http.fetch('/api/ws', {
                method: 'GET',
                cache: 'no-store',
                signal: controller.signal,
              })
            ).status,
          ) === 'denied',
        restore: async (refresh = true) => {
          if (disposed) return false;
          if (refresh) await entry.channels.restore(entry.grant);
          if (disposed) {
            entry.channels.invalidate();
            return false;
          }
          void list();
          return true;
        },
        onSignInRequired: (listener) => entry.channels.onSignInRequired(listener),
      });
      const startPolling = () => {
        if (poll !== undefined || disposed || protocol.client.updateRequired) return;
        poll = setInterval(() => {
          if (!protocol.client.connected) void list();
        }, 15_000);
      };
      startPolling();
      const socket = createProtocolHubSocket(
        protocol.client,
        {
          onAccess: (rights) => applySessionInteractions(rights, id),
          onLifecycle: (snapshots) => applySessionLifecycleSnapshot(snapshots, id),
          onAssistantSettings: (settings) => applySessionAssistantSettings(settings, id),
          onSessions: (sessions) => {
            if (disposed) return;
            const present = new Set(sessions.map((session) => session.id));
            for (const key of Object.keys(sessionsStore.state.byId))
              if (splitHostId(key)?.hostId === id && !present.has(key)) options.onRemoved?.(key);
            applySessionsSnapshot({ sessions }, id);
          },
          onWorkspaces: (workspaces) => {
            if (disposed) return;
            applyWorkspacesSnapshot({ workspaces }, id);
          },
          onNotice: options.onNotice,
          onChannel: (frame) => {
            dispatchChannelFrame(frame);
            dispatchHeldSessionChannel(frame);
          },
          onThreadFrame: (sessionId, threadId, frame) => {
            if (!applyThreadTranscriptFrame(sessionId, threadId, frame))
              applyThreadFrame(threadStoreKey(sessionId, threadId), frame);
          },
          onOpen: () => {
            stopPolling();
            if (!disposed) options.onConnectivity?.(id, 'connected');
          },
          onUpdateRequired: stopPolling,
          onClose: () => {
            if (disposed) return;
            startPolling();
            options.onConnectivity?.(id, 'reconnecting');
            options.onDisconnect?.(id);
            markSocketClosed(id);
          },
        },
        id,
      );
      const unbind = bindHostTransport(
        id,
        (frame) => socket.send(frame),
        (...args) => socket.invokePlugin(...args),
        (sessionId, threadId) => socket.watchThread(sessionId, threadId),
        (request, signal) => socket.readHome(request, signal),
      );
      const unbindHttp = bindBrowserTransport(entry.channels.http, id);
      setWorkspaceHostLabel(id, entry.host.label);
      const runtime = {
        entry,
        compositions: undefined as RemoteWebCompositions | undefined,
        focus(sessionId: string | null, handoff?: TranscriptHandoff) {
          if (handoff && splitHostId(handoff.sessionId)?.hostId === id) protocol.focus(sessionId, handoff);
          else protocol.focus(sessionId);
        },
        watchSessions(ids: readonly string[]) {
          socket.watchSessions(ids);
        },
        watchSelectedChannels(selections: ReadonlyMap<string, readonly string[]>) {
          socket.watchSelectedChannels?.(selections);
        },
        stop() {
          disposed = true;
          options.onConnectivity?.(id, 'offline');
          controller.abort();
          stopPolling();
          unbind();
          unbindHttp();
          socket.close();
          options.onDisconnect?.(id);
          protocol.stop();
          entry.channels.invalidate();
          setWorkspaceHostLabel(id, undefined);
        },
      };
      running.set(id, runtime);
      if (focused && splitHostId(focused)?.hostId === id) runtime.focus(focused);
      // Execute only this cockpit's already signed plugin copies, never a remote composition's URLs.
      void sealedHttpSession
        .fetch('/api/hosts', { signal: controller.signal })
        .then(async (response) => {
          if (!response.ok) throw new Error('Host plugin inventory unavailable.');
          const body = (await response.json()) as {
            hosts: { hostKey: string; hostId?: string; origin: string; packages?: { pluginId: string }[] }[];
          };
          const verified = body.hosts.find(
            (host) => host.hostKey === entry.host.hostKey && host.origin === entry.host.origin && host.hostId === id,
          );
          return readRemoteWebCompositions((verified?.packages ?? []).map((item) => item.pluginId));
        })
        .then((compositions) => {
          if (disposed) return;
          runtime.compositions = compositions;
          options.onChanged();
        })
        .catch((error: unknown) => {
          /* Fail closed: no remote plugins mount without this cockpit's verified copies. */
          if (!disposed) clientLogger.warn('Paired host plugin inventory failed:', error);
        });
    }
    options.onChanged();
  };
  const stopWatching = onPairedHostsChanged(sync);
  sync();
  const restore = async () => {
    if (restoring || stopped) return;
    restoring = true;
    const publish = options.beginInventory?.();
    let received = false;
    try {
      const response = await sealedHttpSession.fetch('/api/hosts', { signal: lifetime.signal });
      if (!response.ok) return;
      const body = (await response.json()) as { hosts?: PairedHost['host'][] };
      if (stopped || !Array.isArray(body.hosts)) return;
      received = true;
      if (publish && !publish(body.hosts)) return;
      for (const entry of pairedHosts()) {
        if (body.hosts.some((host) => host.hostKey === entry.host.hostKey && host.origin === entry.host.origin))
          continue;
        forgetPairedHost(entry.host);
        try {
          window.sessionStorage.removeItem(hostPairingStorageKey(entry.host));
        } catch (error: unknown) {
          /* Storage denied, removed host stays disconnected in memory. */
          clientLogger.warn('Could not clear stored host pairing:', error);
        }
      }
      for (const host of body.hosts) {
        if (
          stopped ||
          pairedHosts().some((entry) => entry.host.hostKey === host.hostKey && entry.host.origin === host.origin)
        )
          continue;
        try {
          const grant = readHostPairing(host, window.sessionStorage);
          if (grant && !stopped) await connectPairedHost(host, grant, lifetime.signal);
        } catch (error: unknown) {
          /* Unavailable stored host stays unconnected. Other hosts still restore. */
          clientLogger.warn('Could not restore stored paired host:', error);
        }
      }
    } finally {
      if (!received && !stopped) publish?.();
      restoring = false;
    }
  };
  const refresh = () =>
    void restore().catch((error: unknown) => {
      if (!stopped) clientLogger.warn('Paired host restore failed:', error);
    });
  refresh();
  const restoreTimer = setInterval(refresh, 15_000);
  return {
    refresh,
    focus(sessionId: string | null, handoff?: TranscriptHandoff) {
      focused = sessionId;
      for (const [id, runtime] of running)
        runtime.focus(sessionId && splitHostId(sessionId)?.hostId === id ? sessionId : null, handoff);
    },
    watchSessions(ids: Iterable<string>) {
      const desired = [...ids];
      for (const [id, runtime] of running)
        runtime.watchSessions(desired.filter((key) => splitHostId(key)?.hostId === id));
    },
    watchSelectedChannels(selections: ReadonlyMap<string, readonly string[]>) {
      for (const [id, runtime] of running) {
        const filtered = new Map<string, readonly string[]>();
        for (const [key, types] of selections) {
          if (splitHostId(key)?.hostId === id) filtered.set(key, types);
        }
        runtime.watchSelectedChannels(filtered);
      }
    },
    compositions(hostId: string) {
      return running.get(hostId)?.compositions;
    },
    stop() {
      stopped = true;
      lifetime.abort();
      stopWatching();
      clearInterval(restoreTimer);
      for (const runtime of running.values()) runtime.stop();
      running.clear();
    },
  };
}
