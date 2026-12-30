import { t } from '@agimon-ai/po-core/native';
import {
  activateWebPluginSession,
  activateWebPluginWorkspace,
  applySessionsSnapshot,
  applyWorkspacesSnapshot,
  connectStages,
  removeHostWebPlugins,
  sessionsStore,
  setActiveSession,
  splitHostId,
} from '@agimon-ai/po-web-dashboard/core';
import { Data, Duration, Effect } from 'effect';
import { fetch as nativeFetch } from 'expo/fetch';

import { createPinnedLanTransport, isLanTlsTrustError } from '../../modules/po-lan-tls';
import { createTailcatTransport, nativeTailcatDialer } from '../../modules/po-tailcat';
import { HostLinkApiUnavailable } from '../dataTypes/hostLinkErrors';
import { RelayLinkError } from '../dataTypes/relayLinkError';
import { bindCloudApi } from '../services/apiTransport';
import { bundleCacheStorage } from '../services/bundleCache';
import { purgeNativeBundleUpdates, type NativeBundleUpdateChoice } from '../services/bundleUpdates';
import { type CloudHostRecord, isCloudHost, removeCloudHost, renameCloudHost } from '../services/cloudHosts';
import {
  currentSession,
  forgetHost,
  loadRelayCapability,
  loadTailcatRoute,
  observeHostMetadata,
  type HostRecord,
  reconnect,
  renameHost,
  rescan as rescanHost,
  type TrustedSession,
} from '../services/deviceTrust';
import { createHostLinkBroker } from '../services/hostLinkBroker';
import { forgetHostModules } from '../services/hostModules';
import { hostSnapshots } from '../services/hostSnapshots';
import { nativeLogger } from '../services/nativeLogger';
import { startNativePush, startPushEnrollment, unregisterNativePush } from '../services/nativePush';
import { type PairingOptions, parsePairingUrl } from '../services/pairing';
import type { PluginCompatibility } from '../services/pluginRuntime';
import { createRelayTransport } from '../services/relayTransport';
import { isRelayTrustError } from '../services/relayTransport/route';
import { clearCached } from '../services/requestCache';
import {
  cloudApiSend,
  cloudComputerLink,
  cloudPushEnrollment,
  probeCloudComputer,
  refreshCloudComputers,
  startCloudRuntime,
} from './cloudRuntime';
import { type AppLifecycle, type ForegroundTimeout, startForegroundTimeout } from './controllers/appLifecycle';
import { type ActivityLoadState, type LiveRuntime, startLiveRuntime } from './liveRuntime';
import { activateNativeTemplateHost, resetNativeTemplateChoice } from './nativeTemplate';

/** Forget tells a reachable computer or Po Cloud to stop pushing to this phone, but never waits on an offline one. */
const PUSH_DEREGISTER_DEADLINE_MS = 2_000;
/** Maximum foreground connecting wait per host before exposing Retry; internal retries do not reset it. */
const FOREGROUND_CONNECT_BUDGET_MS = 60_000;

class HostRaceFailure extends Data.TaggedError('HostRaceFailure')<{
  readonly cause: unknown;
}> {}

function raceWithAbort<T>(operation: Promise<T>, signal: AbortSignal, onLateResolve?: (value: T) => void): Promise<T> {
  if (signal.aborted) {
    void operation.then(
      (value) => onLateResolve?.(value),
      () => undefined,
    );
    return Promise.reject(new Error('The host connection was replaced.'));
  }
  return Effect.runPromise(
    Effect.callback<T, HostRaceFailure>((resume) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        resume(Effect.fail(new HostRaceFailure({ cause: new Error('The host connection was replaced.') })));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      operation.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          if (settled) {
            onLateResolve?.(value);
            return;
          }
          settled = true;
          resume(Effect.succeed(value));
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          if (settled) return;
          settled = true;
          resume(Effect.fail(new HostRaceFailure({ cause: error })));
        },
      );
      return Effect.sync(() => {
        settled = true;
        signal.removeEventListener('abort', onAbort);
      });
    }),
  ).catch((error: unknown) => {
    throw error instanceof HostRaceFailure ? error.cause : error;
  });
}
async function withinDeadline(operation: Promise<unknown>, deferred: string): Promise<void> {
  await Effect.runPromise(
    Effect.tryPromise({
      try: () => operation,
      catch: (cause) => new HostRaceFailure({ cause }),
    }).pipe(
      Effect.timeoutOption(Duration.millis(PUSH_DEREGISTER_DEADLINE_MS)),
      Effect.catch(() =>
        Effect.sync(() => {
          nativeLogger.warn(deferred);
        }),
      ),
      Effect.asVoid,
    ),
  );
}

export interface HostRuntimeState {
  /** A QR-paired computer, or a Po Cloud org reached with the person's identity cookie. */
  host: HostRecord | CloudHostRecord;
  /** Cloud-listed computers with a signer still run the full hub, without a paired preface. */
  stages?: (typeof connectStages)[keyof typeof connectStages];
  status: 'connecting' | 'connected' | 'disconnected' | 'update_required';
  runtime?: LiveRuntime;
  error?: string;
  sessionExpired?: true;
  linkError?: string;
  /** An explicit rejection or local trust removal, not a transport outage. */
  admissionLost?: true;
  /** Incompatible plugins do not change this host's connection status. */
  pluginCompatibility?: readonly PluginCompatibility[];
  /** A paired computer its own connection cannot reach, running through Po Cloud for now. */
  via?: 'cloud';
  /** ISO 8601, while offline: the computer closed remote access at its own time limit, as Cloud last heard. */
  closedAtLimit?: string;
  /** The host can already answer HTTP requests before or between live-feed frames. */
  httpReady?: true;
  /** The first live-feed sessions frame did not arrive within the initial wait window. */
  feedStalled?: true;
}

/** Whether a host can answer HTTP actions right now, even while its live feed is still connecting. */
export function canRequest(state: Pick<HostRuntimeState, 'status' | 'httpReady'>): boolean {
  return state.status === 'connected' || (state.status === 'connecting' && state.httpReady === true);
}

interface HostRuntimeEntry extends HostRuntimeState {
  controller: AbortController;
  push?: ReturnType<typeof startNativePush>;
  lanTransport?: TrustedSession['lanTransport'];
  foregroundBudget?: ForegroundTimeout;
}

function sameHostState(left: HostRuntimeState, right: HostRuntimeState): boolean {
  return (
    left.host === right.host &&
    left.stages === right.stages &&
    left.status === right.status &&
    left.runtime === right.runtime &&
    left.error === right.error &&
    left.linkError === right.linkError &&
    left.sessionExpired === right.sessionExpired &&
    left.admissionLost === right.admissionLost &&
    left.pluginCompatibility === right.pluginCompatibility &&
    left.via === right.via &&
    left.closedAtLimit === right.closedAtLimit &&
    left.httpReady === right.httpReady &&
    left.feedStalled === right.feedStalled
  );
}

/** Each host owns its lifetime. A failed reconnect never closes a sibling host. */
export function createHostRuntimes(
  options: {
    onRelayEnded?: (id: string) => void;
    beforeForget?: (hostId: string, reason?: 'cloud') => Promise<void>;
    changed?: (states: readonly HostRuntimeState[]) => void;
    activity?: (hostId: string, owner: string, state: ActivityLoadState) => void;
    clearActivity?: (hostId: string) => void;
    onBundleUpdate?: (host: HostRecord | CloudHostRecord, choice: NativeBundleUpdateChoice) => void;
    /** The app's shared foreground source, for every connect and reconnect timer. */
    lifecycle?: AppLifecycle;
  } = {},
) {
  const entries = new Map<string, HostRuntimeEntry>();
  const forgetting = new Set<string>();
  const broker = createHostLinkBroker();
  const repairs = new Map<string, { left: HostRuntimeEntry; right: HostRuntimeEntry; controller: AbortController }>();
  const repairLinks = () => {
    // Host links join paired computers; a cloud host has no pairing keys to offer hints with.
    const connected = [...entries.values()].filter(
      (entry) => entry.status === 'connected' && !isCloudHost(entry.host) && entry.via === undefined,
    );
    for (let i = 0; i < connected.length; i++)
      for (const right of connected.slice(i + 1)) {
        const left = connected[i]!;
        const key = [left.host.id, right.host.id].sort().join('/');
        const previous = repairs.get(key);
        if (previous?.left === left && previous.right === right) continue;
        previous?.controller.abort();
        const operation = { left, right, controller: new AbortController() };
        repairs.set(key, operation);
        // This only offers hints for an already reciprocal link. Pairing never creates a link.
        void broker.repair(left.host.id, right.host.id, operation.controller.signal).catch((error: unknown) => {
          if (closed || operation.controller.signal.aborted) return;
          const affected =
            error instanceof HostLinkApiUnavailable
              ? [left, right].filter((entry) => entry.host.id === error.phoneUUID)
              : [left, right];
          for (const entry of affected)
            entry.linkError =
              error instanceof Error
                ? error.message
                : t(
                    'native.hostRuntimes.linkRecoveryFailed',
                    'Host link recovery failed. Open Hosts to check the link.',
                  );
          changed();
        });
      }
  };
  let focused: string | null = null;
  let closed = false;
  let scan: { controller: AbortController; hostId?: string } | undefined;
  // Unchanged hosts keep their state object, and an unchanged list is not reported: a focus change
  // or a repeated status would otherwise re-render every screen of the app.
  let reported: readonly HostRuntimeState[] = [];
  const snapshot = (): readonly HostRuntimeState[] => {
    const next = [...entries.values()]

      .map(
        ({
          host,
          status,
          runtime,
          error,
          linkError,
          pluginCompatibility,
          via,
          sessionExpired,
          admissionLost,
          httpReady,
          feedStalled,
        }) => {
          const closedAtLimit = status !== 'connected' && isCloudHost(host) ? host.closedAtLimit : undefined;
          const state = {
            host,
            stages:
              via === 'cloud' || (isCloudHost(host) && host.computer?.publicKey)
                ? connectStages.local
                : isCloudHost(host)
                  ? connectStages.cloud
                  : connectStages.paired,
            status,
            runtime,
            error,
            linkError,
            pluginCompatibility,
            ...(via ? { via } : {}),
            ...(sessionExpired ? { sessionExpired } : {}),
            ...(admissionLost ? { admissionLost } : {}),
            ...(closedAtLimit ? { closedAtLimit } : {}),
            ...(httpReady ? { httpReady } : {}),
            ...(feedStalled ? { feedStalled } : {}),
          };
          const previous = reported.find((candidate) => candidate.host.id === host.id);
          return previous && sameHostState(previous, state) ? previous : state;
        },
      );
    return next.length === reported.length && next.every((state, index) => state === reported[index]) ? reported : next;
  };
  const changed = () => {
    activateNativeTemplateHost(
      focused === null ? (entries.size === 1 ? entries.keys().next().value : undefined) : splitHostId(focused)?.hostId,
    );
    const next = snapshot();
    if (next === reported) return;
    reported = next;
    options.changed?.(next);
  };
  const offerBundleUpdate = (entry: HostRuntimeEntry, active: () => boolean) => {
    const notify = options.onBundleUpdate;
    if (!notify) return;
    return (choice: NativeBundleUpdateChoice) => {
      if (active()) notify(entry.host, choice);
    };
  };
  const clearForegroundBudget = (entry: HostRuntimeEntry) => {
    entry.foregroundBudget?.stop();
    entry.foregroundBudget = undefined;
  };
  const stopEntry = (entry: HostRuntimeEntry, preserveHost = false) => {
    const ownsHost = entries.get(entry.host.id) === entry;
    clearForegroundBudget(entry);

    entry.controller.abort();
    for (const [key, operation] of repairs)
      if (operation.left === entry || operation.right === entry) {
        operation.controller.abort();
        repairs.delete(key);
      }
    entry.push?.stop();
    entry.runtime?.close({ preserveHost });
    if (ownsHost) options.clearActivity?.(entry.host.id);
    entry.lanTransport?.close();
    entry.lanTransport = undefined;
  };
  const expireForegroundBudget = (entry: HostRuntimeEntry, active: () => boolean) => {
    if (!active() || entry.status !== 'connecting') return;
    clearForegroundBudget(entry);
    const timeoutError = t('native.hostRuntimes.connectTimedOut', 'Connecting to this host timed out. Try again.');
    stopEntry(entry, true);
    entry.runtime = undefined;
    entry.push = undefined;
    delete entry.httpReady;
    delete entry.feedStalled;
    entry.status = 'disconnected';
    entry.error = timeoutError;
    changed();
  };
  const armForegroundBudget = (
    entry: HostRuntimeEntry,
    active: () => boolean,
    budgetMs = FOREGROUND_CONNECT_BUDGET_MS,
  ): boolean => {
    clearForegroundBudget(entry);
    if (budgetMs <= 0) {
      expireForegroundBudget(entry, active);
      return false;
    }
    entry.foregroundBudget = startForegroundTimeout(
      budgetMs,
      () => expireForegroundBudget(entry, active),
      options.lifecycle,
    );
    return true;
  };

  const dropCloudEntry = (entry: HostRuntimeEntry) => {
    const { id } = entry.host;
    stopEntry(entry);
    entries.delete(id);
    applySessionsSnapshot({ sessions: [] }, id);
    applyWorkspacesSnapshot({ workspaces: [] }, id);
    if (focused !== null && splitHostId(focused)?.hostId === id) {
      focused = null;
      setActiveSession(null);
      activateWebPluginSession(null);
      activateWebPluginWorkspace(null);
    }
    if (isCloudHost(entry.host)) {
      hostSnapshots.purgeHost(entry.host);
      // Earlier releases stored relay summaries under the synthetic paired identity.
      if (entry.host.computer) hostSnapshots.purgeHost({ id });
    }
    clearCached(`settings:${id}:`);
    removeHostWebPlugins(id);
    forgetHostModules(id);
    changed();
    return options.beforeForget?.(id, 'cloud');
  };
  const retireCloudEntry = (entry: HostRuntimeEntry) => {
    void dropCloudEntry(entry)?.catch(() => nativeLogger.warn('Cloud host cache cleanup failed.'));
    if (isCloudHost(entry.host) && entry.host.computer) options.onRelayEnded?.(entry.host.id);
  };

  const tailcatTransport = async (hostId: string) => {
    const { address, identity } = await loadTailcatRoute(hostId);
    return createTailcatTransport(nativeTailcatDialer(address, identity));
  };

  /** How a paired computer is reached: its relay route, Tailcat, its pinned private network, or plain HTTPS. */
  const pairedTransport = async (host: HostRecord) =>
    !host.tlsCertificateSha256 && !host.relayRoute && !host.tailcat
      ? undefined
      : host.relayRoute
        ? createRelayTransport({
            origin: host.origin,
            route: host.relayRoute,
            capability: await loadRelayCapability(host.id),
            signer: host.signer.publicKey,
          })
        : host.tailcat
          ? tailcatTransport(host.id)
          : createPinnedLanTransport(host.origin, host.tlsCertificateSha256!);

  /** Cloud hosts poll and focus over cookie admission. Only the Cloud service enrolls push. */
  const connectCloud = (
    host: CloudHostRecord,
    requestPermission: boolean,
    inheritedBudgetMs?: number,
  ): LiveRuntime | undefined => {
    if (
      host.computer &&
      (host.computer.protocolVersion !== 1 ||
        host.computer.state !== 'online' ||
        !host.computer.grantEpoch ||
        host.computer.terminal ||
        !host.computer.publicKey)
    )
      return undefined;
    // An explicit hosted workspace switch rotates the saved service id, not the computer listings.
    if (host.hosted && !host.computer && host.workspaceId !== undefined) {
      for (const candidate of entries.values()) {
        const existing = candidate.host;
        if (
          isCloudHost(existing) &&
          existing.hosted &&
          !existing.computer &&
          existing.id !== host.id &&
          existing.workspaceId !== host.workspaceId &&
          existing.networkId === host.networkId &&
          existing.person.issuer === host.person.issuer &&
          existing.person.subject === host.person.subject
        )
          retireCloudEntry(candidate);
      }
    }
    const previous = entries.get(host.id);
    if (previous) stopEntry(previous);
    const entry: HostRuntimeEntry = { host, status: 'connecting', controller: new AbortController() };
    entries.set(host.id, entry);
    const active = () =>
      !closed && entries.get(host.id) === entry && !entry.controller.signal.aborted && !forgetting.has(host.id);
    let discovering = false;
    const discoverComputers = async () => {
      discovering = true;
      try {
        // A listing started before a socket loss cannot authorize its replacement.
        const offline = new Set([...entries.values()].filter((candidate) => candidate.status === 'disconnected'));
        const computers = await refreshCloudComputers(host, {}, entry.controller.signal);
        if (!active() || !computers) return;
        for (const candidate of entries.values()) {
          const existing = candidate.host;
          if (
            !isCloudHost(existing) ||
            !existing.computer ||
            existing.networkId !== host.networkId ||
            existing.person.issuer !== host.person.issuer ||
            existing.person.subject !== host.person.subject
          )
            continue;
          const latest = computers.find(({ id }) => id === existing.id);
          const next = latest?.computer;
          if (
            !latest ||
            !next ||
            next.terminal ||
            next.protocolVersion !== 1 ||
            next.hostId !== existing.computer.hostId ||
            next.generation !== existing.computer.generation ||
            next.grantEpoch !== existing.computer.grantEpoch ||
            next.publicKey !== existing.computer.publicKey ||
            (next.state !== 'online' && next.state !== 'offline')
          ) {
            retireCloudEntry(candidate);
            continue;
          }
          // Only a fresh directory read for the same admission can resume a dropped socket.
          if (
            next.state === 'online' &&
            offline.has(candidate) &&
            candidate.status === 'disconnected' &&
            !candidate.admissionLost &&
            !forgetting.has(latest.id)
          )
            connectCloud(latest, false);
          else if (
            latest.label !== existing.label ||
            next.state !== existing.computer.state ||
            next.authorizedCount !== existing.computer.authorizedCount ||
            latest.closedAtLimit !== existing.closedAtLimit
          ) {
            candidate.host = latest;
            changed();
          }
        }
        // Discovery is not consent. Only an explicit selection starts an admission.
      } catch (error) {
        if (active())
          nativeLogger.warn('Linked computer refresh deferred:', error instanceof Error ? error.name : 'unknown');
      } finally {
        discovering = false;
      }
    };
    const send = cloudApiSend(host, {
      onAdmissionLost: () => {
        if (active()) retireCloudEntry(entry);
      },
    });
    const socketLost = () => {
      if (!active()) return;
      stopEntry(entry);
      entry.runtime = undefined;
      entry.status = 'disconnected';
      changed();
      // Bridge close codes are not authority. Fence the old runtime before probing, even for 1000.
      void probeCloudComputer(host)
        .then((valid) => {
          if (valid === false && !closed && entries.get(host.id) === entry) retireCloudEntry(entry);
        })
        .catch(() => undefined);
    };
    const publicKey = host.computer?.publicKey;
    // A computer whose bundle signer Cloud lists runs as a paired computer does: activity, plugins and its own UI.
    const runtime = publicKey
      ? startLiveRuntime(
          {
            hostId: host.id,
            origin: host.origin,
            sealed: send,
            openLink: cloudComputerLink(host, { signal: entry.controller.signal, onUnexpectedClose: socketLost }),
          },
          {
            id: host.id,
            origin: host.origin,
            trustedDeviceId: `cloud:${host.person.subject}`,
            signer: { publicKey, revision: 0 },
            label: host.label,
            ...(host.displayName === undefined ? {} : { displayName: host.displayName }),
          },
          socketLost,
          (owner, state) => {
            if (active()) options.activity?.(host.id, owner, state);
          },
          {
            lifecycle: options.lifecycle,
            onSummariesLoaded() {
              if (!active()) return;
              clearForegroundBudget(entry);
              if (entry.status === 'connected' && !entry.feedStalled) return;
              entry.status = 'connected';
              entry.httpReady = true;
              delete entry.feedStalled;
              entry.error = undefined;
              changed();
            },
            onFeedLost() {
              if (!active() || entry.status !== 'connected') return;
              entry.status = 'connecting';
              armForegroundBudget(entry, active);
              changed();
            },
            onFeedStalled() {
              if (!active() || entry.status !== 'connecting') return;
              entry.feedStalled = true;
              changed();
            },
            onPluginCompatibility(issues) {
              if (!active()) return;
              entry.pluginCompatibility = issues;
              changed();
            },
            onBundleUpdate: offerBundleUpdate(entry, active),
            onUpdateRequired() {
              if (!active()) return;
              clearForegroundBudget(entry);
              entry.status = 'update_required';
              delete entry.feedStalled;
              changed();
            },
          },
        )
      : startCloudRuntime(host, {
          lifecycle: options.lifecycle,
          onSummariesLoaded() {
            if (!active()) return;
            clearForegroundBudget(entry);
            if (entry.status !== 'connected') {
              entry.status = 'connected';
              changed();
            }
            if (!host.computer && host.hosted && !discovering) void discoverComputers();
          },
          onError(message, sessionExpired) {
            if (!active() || (entry.error === message && entry.sessionExpired === sessionExpired)) return;
            if (sessionExpired) {
              entry.sessionExpired = true;
              for (const candidate of entries.values()) {
                const linked = candidate.host;
                if (
                  isCloudHost(linked) &&
                  linked.computer &&
                  linked.networkId === host.networkId &&
                  linked.person.issuer === host.person.issuer &&
                  linked.person.subject === host.person.subject
                )
                  retireCloudEntry(candidate);
              }
            } else delete entry.sessionExpired;
            entry.error = message;
            if (message !== undefined && (entry.status === 'connecting' || host.computer)) {
              clearForegroundBudget(entry);
              entry.status = 'disconnected';
            }
            changed();
          },
        });
    entry.runtime = runtime;
    // Settings and other host calls reach this Po Cloud host with the person's sign-in until it stops.
    entry.controller.signal.addEventListener('abort', bindCloudApi(host.id, send), { once: true });
    if (!host.computer) entry.push = startPushEnrollment(cloudPushEnrollment(host), requestPermission);
    if (!armForegroundBudget(entry, active, inheritedBudgetMs)) return undefined;
    runtime.open(focused !== null && splitHostId(focused)?.hostId === host.id ? focused : null);
    changed();
    return runtime;
  };

  async function connect(host: HostRecord, session?: TrustedSession, requestPermission?: boolean): Promise<LiveRuntime>;
  async function connect(
    host: HostRecord | CloudHostRecord,
    session?: TrustedSession,
    requestPermission?: boolean,
  ): Promise<LiveRuntime | undefined>;
  async function connect(
    host: HostRecord | CloudHostRecord,
    session?: TrustedSession,
    requestPermission = false,
  ): Promise<LiveRuntime | undefined> {
    return connectInternal(host, session, requestPermission);
  }
  async function connectInternal(
    host: HostRecord | CloudHostRecord,
    session?: TrustedSession,
    requestPermission = false,
    inheritedBudgetMs?: number,
  ): Promise<LiveRuntime | undefined> {
    if (closed) throw new Error('The host runtimes are closed.');
    if (forgetting.has(host.id)) throw new Error('This host is being forgotten.');
    if (isCloudHost(host)) return connectCloud(host, requestPermission, inheritedBudgetMs);
    if (scan?.hostId === host.id) throw new Error('This host is being rescanned.');
    if (session && (session.hostId !== host.id || session.origin !== host.origin))
      throw new Error('The trusted session belongs to another host.');
    if (session && (host.tlsCertificateSha256 || host.relayRoute || host.tailcat) && !session.lanTransport)
      throw new Error(
        host.relayRoute
          ? 'The relay session has no relay transport.'
          : host.tailcat
            ? 'The Tailcat session has no Tailcat transport.'
            : 'The LAN session has no pinned WebSocket transport.',
      );
    const previous = entries.get(host.id);
    if (previous)
      stopEntry(previous, !isCloudHost(previous.host) && previous.host.signer.publicKey === host.signer.publicKey);
    const entry: HostRuntimeEntry = {
      host,
      status: 'connecting',
      controller: new AbortController(),
      ...(previous?.admissionLost ? { admissionLost: true } : {}),
    };
    entries.set(host.id, entry);
    const saved = hostSnapshots.open(host).read();
    if (saved) {
      applySessionsSnapshot({ sessions: saved.sessions }, host.id);
      applyWorkspacesSnapshot({ workspaces: saved.workspaces }, host.id);
    }
    changed();
    const active = () =>
      !closed &&
      entries.get(host.id) === entry &&
      !entry.controller.signal.aborted &&
      !forgetting.has(host.id) &&
      scan?.hostId !== host.id;
    if (!armForegroundBudget(entry, active, inheritedBudgetMs)) {
      throw new Error(t('native.hostRuntimes.connectTimedOut', 'Connecting to this host timed out. Try again.'));
    }
    try {
      // A relay host never touches its Cloud origin directly, so its transport is chosen before any request.
      // Plain HTTPS starts without waiting, so cached plugins start before authentication.
      const transport =
        session || (!host.tlsCertificateSha256 && !host.relayRoute && !host.tailcat)
          ? undefined
          : await raceWithAbort(pairedTransport(host), entry.controller.signal, (late) => late?.close());
      entry.lanTransport = session?.lanTransport ?? transport;
      const trustedSession =
        session ??
        reconnect(host.origin, transport?.fetch ?? nativeFetch, {
          hostId: host.id,
          signal: entry.controller.signal,
        }).then((trusted) => {
          if (!active()) throw new Error('The host connection was replaced.');
          if (transport) trusted.lanTransport = transport;
          return trusted;
        });
      const runtime = startLiveRuntime(
        trustedSession,
        host,
        () => {
          if (!active()) return;
          void connectInternal(host, undefined, false, entry.foregroundBudget?.remaining()).catch((error: unknown) =>
            nativeLogger.warn('Native host reconnect failed:', error),
          );
        },
        (owner, state) => {
          if (active()) options.activity?.(host.id, owner, state);
        },
        {
          lifecycle: options.lifecycle,
          observeCompositions(body) {
            void observeHostMetadata(host.id, body)
              .then((updated) => {
                if (!active() || !updated) return;
                Object.assign(host, updated);
                entry.host = updated;
                changed();
              })
              .catch((error: unknown) => {
                if (active())
                  entry.error =
                    error instanceof Error
                      ? error.message
                      : t('native.hostRuntimes.metadataUnavailable', 'Computer metadata unavailable.');
              });
          },
          onSummariesLoaded() {
            if (!active()) return;
            clearForegroundBudget(entry);
            if (entry.status === 'connected' && !entry.feedStalled) return;
            entry.status = 'connected';
            delete entry.feedStalled;
            delete entry.admissionLost;
            changed();
            repairLinks();
          },
          onFeedLost() {
            if (!active() || entry.status !== 'connected') return;
            entry.status = 'connecting';
            armForegroundBudget(entry, active);
            changed();
          },
          onFeedStalled() {
            if (!active() || entry.status !== 'connecting') return;
            entry.feedStalled = true;
            changed();
          },
          onPluginCompatibility(issues) {
            if (!active()) return;
            entry.pluginCompatibility = issues;
            changed();
          },
          onBundleUpdate: offerBundleUpdate(entry, active),
          onUpdateRequired() {
            if (!active()) return;
            clearForegroundBudget(entry);
            entry.status = 'update_required';
            delete entry.feedStalled;
            changed();
          },
        },
      );
      entry.runtime = runtime;
      runtime.open(focused !== null && splitHostId(focused)?.hostId === host.id ? focused : null);
      changed();
      const trusted = await raceWithAbort(Promise.resolve(trustedSession), entry.controller.signal);
      if (!active()) throw new Error('The host connection was replaced.');
      entry.httpReady = true;
      entry.push = startNativePush(trusted, requestPermission, host.id);
      changed();
      return runtime;
    } catch (error) {
      clearForegroundBudget(entry);
      entry.lanTransport?.close();
      entry.lanTransport = undefined;
      if (active()) {
        if (
          isLanTlsTrustError(error) ||
          isRelayTrustError(error) ||
          (error instanceof Error && 'code' in error && error.code === 'device_sign_in')
        )
          entry.admissionLost = true;
        entry.status = 'disconnected';
        entry.error =
          error instanceof Error
            ? error.message
            : t('native.hostRuntimes.connectFailed', 'Could not connect to this host.');
        changed();
      }
      if (error instanceof Error) throw error;
      throw new Error(t('native.hostRuntimes.connectFailed', 'Could not connect to this host.'), { cause: error });
    }
  }

  return {
    connect,
    async disconnectPhone(host: CloudHostRecord) {
      const entry = entries.get(host.id);
      if (!entry || entry.host !== host || !host.computer || entry.admissionLost) return false;
      const response = await cloudApiSend(host)({ method: 'POST', target: '/api/relay/disconnect' });
      // A lost acknowledgement is not a confirmed stop. The next directory read can still confirm it.
      if (response.status !== 204) return false;
      if (entries.get(host.id) === entry) retireCloudEntry(entry);
      return true;
    },
    snapshot,
    retryDisconnectedComputers() {
      for (const entry of entries.values()) {
        const { host, status, feedStalled, admissionLost } = entry;
        if (isCloudHost(host) || status === 'update_required' || admissionLost) continue;
        if (status === 'disconnected' || (status === 'connecting' && feedStalled)) {
          void connect(host).catch((error: unknown) => nativeLogger.warn('Native host retry failed:', error));
        }
      }
    },
    async rescan(scanned: string, signal?: AbortSignal, options?: PairingOptions): Promise<TrustedSession> {
      if (closed) throw new Error('The host runtimes are closed.');
      if (scan) throw new Error('A pairing scan is already running.');
      signal?.throwIfAborted();
      const invitation = parsePairingUrl(scanned);
      if (invitation.relay) throw new RelayLinkError();
      const entry = [...entries.values()].find(
        (candidate): candidate is HostRuntimeEntry & { host: HostRecord } =>
          !isCloudHost(candidate.host) && candidate.host.signer.publicKey === invitation.trust.publicKey,
      );
      if (entry && forgetting.has(entry.host.id)) throw new Error('This host is being forgotten.');
      const operation = { controller: new AbortController(), hostId: entry?.host.id };
      scan = operation;
      // A route switch keeps the current route running until the new one proves the same host.
      const switching = entry?.host.relayRoute !== undefined;
      if (entry && !switching) {
        stopEntry(entry);
        entry.runtime = undefined;
        entry.push = undefined;
        entry.status = 'disconnected';
        changed();
      }
      let committed = false;
      let transport: Pick<ReturnType<typeof createPinnedLanTransport>, 'fetch' | 'close' | 'Socket'> | undefined;
      try {
        const combined = AbortSignal.any([operation.controller.signal, ...(signal ? [signal] : [])]);
        transport = invitation.tlsCertificateSha256
          ? createPinnedLanTransport(invitation.origin, invitation.tlsCertificateSha256)
          : invitation.tailcat
            ? createTailcatTransport(
                nativeTailcatDialer(invitation.tailcat.address, invitation.tailcat.pairingIdentity),
              )
            : undefined;
        const attempt =
          invitation.tailcat && invitation.committed
            ? {
                ...options,
                async switchTransport(hostId: string) {
                  transport?.close();
                  transport = undefined;
                  transport = await tailcatTransport(hostId);
                  return transport.fetch;
                },
              }
            : options;
        let trusted = attempt
          ? await rescanHost(scanned, transport?.fetch ?? nativeFetch, combined, attempt)
          : await rescanHost(scanned, transport?.fetch ?? nativeFetch, combined);
        if (invitation.tailcat && !invitation.committed) {
          // The host now drops the QR's pairing key and restarts on this phone's own key, so sign in again with it.
          const pairingTransport = transport;
          transport = undefined;
          pairingTransport?.close();
          transport = await tailcatTransport(trusted.hostId);
          trusted = await reconnect(trusted.origin, transport.fetch, { hostId: trusted.hostId, signal: combined });
        }
        if (transport) trusted.lanTransport = transport;
        committed = true;
        if (entry && switching) {
          stopEntry(entry);
          entry.runtime = undefined;
          entry.push = undefined;
          entry.status = 'disconnected';
          changed();
        }
        // Closing the manager still refuses the result. A person's late Cancel does not: the trust is
        // already saved, so the caller connects it rather than leaving it without a runtime.
        operation.controller.signal.throwIfAborted();
        return trusted;
      } finally {
        if (!committed || operation.controller.signal.aborted) transport?.close();
        if (scan === operation) scan = undefined;
        // A failed or cancelled rescan never leaves the computer it stopped offline.
        if (
          !committed &&
          entry &&
          !switching &&
          !closed &&
          entries.get(entry.host.id) === entry &&
          !forgetting.has(entry.host.id)
        )
          void connect(entry.host).catch((error: unknown) => nativeLogger.warn('Native host reconnect failed:', error));
      }
    },
    forSession(sessionId: string): LiveRuntime | undefined {
      const owner = splitHostId(sessionId);
      return owner === undefined ? undefined : entries.get(owner.hostId)?.runtime;
    },
    open(sessionId: string | null) {
      focused = sessionId;
      for (const [hostId, entry] of entries)
        entry.runtime?.open(sessionId !== null && splitHostId(sessionId)?.hostId === hostId ? sessionId : null);
      setActiveSession(sessionId);
      activateWebPluginWorkspace(
        sessionId === null ? null : (sessionsStore.state.byId[sessionId]?.summary.workspaceId ?? null),
      );
      activateWebPluginSession(sessionId);
      changed();
    },
    async forget(hostId: string, queueRevoke = true): Promise<void> {
      if (closed) throw new Error('The host runtimes are closed.');
      if (forgetting.has(hostId)) throw new Error('This host is being forgotten.');
      if (scan?.hostId === hostId)
        throw new Error(
          t(
            'native.hostRuntimes.rescanning',
            'Po is pairing with this computer right now. Finish or cancel pairing, then try Forget again.',
          ),
        );
      forgetting.add(hostId);
      const forgotten = entries.get(hostId);
      if (forgotten) {
        forgotten.admissionLost = true;
        if (!isCloudHost(forgotten.host)) hostSnapshots.purgeHost(forgotten.host);
        changed();
      }
      if (forgotten && isCloudHost(forgotten.host)) {
        // A cloud host has no device trust. Push belongs to the person, so it stays while another org of theirs does.
        const cloudHost = forgotten.host;
        try {
          const cleanup = dropCloudEntry(forgotten);
          const sameAccount = [...entries.values()].some(
            (entry) =>
              entry !== forgotten &&
              isCloudHost(entry.host) &&
              !entry.host.computer &&
              entry.host.person.issuer === cloudHost.person.issuer &&
              entry.host.person.subject === cloudHost.person.subject,
          );
          if (!cloudHost.computer && !sameAccount)
            await withinDeadline(
              cloudPushEnrollment(cloudHost)
                .unregister()
                .then((response) => {
                  if (!response.ok) throw new Error('Push deregistration failed.');
                }),
              'Push deregistration deferred; Po Cloud keeps this phone until it signs in again.',
            );
          await Promise.all([cleanup, removeCloudHost(hostId)]);
        } finally {
          forgetting.delete(hostId);
        }
        return;
      }
      const pending = entries.get(hostId);
      if (pending && !pending.push) {
        pending.controller.abort();
        pending.runtime?.close();
        pending.status = 'disconnected';
        changed();
      }
      try {
        // Stop token renewal first, so a late token cannot enroll this phone with the computer again.
        entries.get(hostId)?.push?.stop();
        if (options.beforeForget)
          await withinDeadline(
            options.beforeForget(hostId),
            'Live Activity removal deferred; its registration expires automatically.',
          );
        const session = currentSession(hostId);
        if (session)
          await withinDeadline(
            unregisterNativePush(session),
            'Push deregistration deferred; the computer drops this phone when it revokes it.',
          );
        // Local forget is independent of computer reachability. Revoke-only metadata survives.
        if (queueRevoke) await forgetHost(hostId);
        else await forgetHost(hostId, false);
        const entry = entries.get(hostId);
        if (entry) stopEntry(entry);
        entries.delete(hostId);
        applySessionsSnapshot({ sessions: [] }, hostId);
        applyWorkspacesSnapshot({ workspaces: [] }, hostId);
        removeHostWebPlugins(hostId);
        resetNativeTemplateChoice(hostId);
        clearCached(`settings:${hostId}:`);
        if (focused !== null && splitHostId(focused)?.hostId === hostId) focused = null;
        changed();
        forgetHostModules(hostId);
        purgeNativeBundleUpdates(hostId);
        await bundleCacheStorage(hostId).clear();
      } finally {
        forgetting.delete(hostId);
      }
    },
    /** Two computers can report the same name; the person's rename is what tells them apart. */
    async rename(hostId: string, displayName: string): Promise<void> {
      const current = entries.get(hostId)?.host;
      const updated =
        current && isCloudHost(current)
          ? await renameCloudHost(hostId, displayName)
          : await renameHost(hostId, displayName);
      const entry = entries.get(hostId);
      if (!entry) return;
      // A reconnect reuses the object connect captured, so it must carry the new name too.
      Object.assign(entry.host, updated);
      entry.host = updated;
      changed();
    },
    close() {
      if (closed) return;
      closed = true;
      scan?.controller.abort();
      for (const entry of entries.values()) stopEntry(entry);
      entries.clear();
      resetNativeTemplateChoice();
    },
  };
}

export type HostRuntimes = ReturnType<typeof createHostRuntimes>;
