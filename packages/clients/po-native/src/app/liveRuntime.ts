import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { t } from '@agimon-ai/po-core/native';
import {
  classifyNotificationAlert,
  isPoNotificationEntryData,
  notificationDialogEventKey,
  notificationEntryEventKey,
  PO_NOTIFICATION_ENTRY_TYPE,
} from '@agimon-ai/po-core/notification';
import type { FederationWorkPaused } from '@agimon-ai/po-core/packageApi';
import type { ProtocolLink } from '@agimon-ai/po-core/protocolTransport';
import {
  PoProtocolError,
  transcriptPageQuery,
  type GroupedTranscriptPage,
  type GroupedTranscriptPageRequest,
  type TranscriptItemsPage,
  type ActivityRunPage,
  type ActivityRunRequest,
  type TranscriptItemsRequest,
  type TranscriptPage,
  type TranscriptPageRequest,
} from '@agimon-ai/po-core/sessionProtocol';
import { sessionApiPath, type WebPluginMount, type WebPluginRuntime } from '@agimon-ai/po-core/web';
import {
  activateWebPluginSession,
  activateWebPluginHost,
  applyCaptureFrame,
  disconnectCaptures,
  applyThreadTranscriptFrame,
  resubscribeThreads,
  threadStoreKey,
  activateWebPluginWorkspace,
  bindSessionWebWorkspace,
  bindSessionFileLinkModes,
  applySessionFrame,
  applySessionsSnapshot,
  applySessionInteractions,
  applySessionLifecycleSnapshot,
  applyWorkspacesSnapshot,
  claimDialogMenu,
  clearPendingMenu,
  createPagedTranscript,
  NATIVE_TRANSCRIPT_BYTE_BUDGET,
  createToolCompletionTabs,
  createWebMcpSimulator,
  qualifyHostId,
  splitHostId,
  localHostId,
  transportForHost,
  webPluginRegistryForHost,
  dispatchChannelFrame,
  dispatchHeldSessionChannel as dispatchSessionChannelFrame,
  holdSessionChannels,
  dropSessionStore,
  dropThreads,
  dropTransientTabs,
  endSessionReplay,
  heldSessionChannels,
  heldSessionChannelTypes,
  heldVoiceSessions,
  invokeServerMethod,
  markSocketClosed,
  markUpdateRequired,
  onCaptureStatus,
  composerActorId,
  composerSubmitBinding,
  onBeforeComposerSubmit,
  onComposerSubmitted,
  onHubConnected,
  openTransientTab,
  refreshSessionFacts,
  refreshSessionStats,
  removeSessionWebPlugins,
  sendFrame,
  sendHubFrame,
  sessionModes,
  sessionStoreFor,
  sessionsStore,
  setActiveSession,
  transientTabsStore,
} from '@agimon-ai/po-web-dashboard/core';
import { RESOURCE_CATALOG_ENTRY_TYPE, type SessionNativeComposition } from '@agimon-ai/po-web-dashboard/types';
import { Store } from '@tanstack/store';
import { Deferred, Effect, Exit } from 'effect';
import { AppState } from 'react-native';

import type { SealedHttpRequest } from '../adapters/remoteHttp';
import type { NativeSocketConstructor } from '../adapters/remoteSocket';
import {
  accountGeneration,
  loadLocalAccount,
  receiveGrantPause,
  selectedIdentityIssuer,
} from '../services/accountClient';
import { apiTransportForHost, hostApiPath, hostApiTransport } from '../services/apiTransport';
import {
  createNativeBundleUpdates,
  descriptorOf,
  type NativeBundleUpdateChoice,
  type NativeBundleCatalog,
  type NativeBundleVersions,
} from '../services/bundleUpdates';
import { type Connection, createConnection } from '../services/connection';
import { fetchWithStepUp, hostDisplayName, type HostRecord, type TrustedSession } from '../services/deviceTrust';
import { hostModules, hostModulesForHost, noteHostOwner } from '../services/hostModules';
import { hostSnapshots, type HostSnapshot } from '../services/hostSnapshots';
import { bindNativeLogSend } from '../services/logExport';
import { nativeLogger } from '../services/nativeLogger';
import { presentNativeForegroundNotice } from '../services/nativePush';
import {
  createPluginRuntime,
  type NativeCompositionDescriptor,
  type PluginCompatibility,
} from '../services/pluginRuntime';
import { type SessionRuntime, startSessionRuntime, whenConnected } from '../services/sessionRuntime';
import { bundledPlugins } from './bundledPlugins';
import { type AppLifecycle, createAppLifecycle } from './controllers/appLifecycle';
import { environmentSwitchRecovery } from './environmentSwitchRecovery';
import { createHomeReader, type HomeReader } from './homeState';
import { setNativeTemplateChoice } from './nativeTemplate';
/** `client=native` tells the host a phone needs its native build, which it otherwise defers. */
const COMPOSITIONS_ROUTE = '/api/compositions?client=native';
const BUNDLE_REQUEST_TIMEOUT_MS = 8_000;
const BUNDLE_QUEUE_WAIT_TIMEOUT_MS = 24_000;
const BUNDLE_BODY_IDLE_TIMEOUT_MS = 8_000;
const BUNDLE_BODY_MAX_TIMEOUT_MS = 60_000;
const BUNDLED_IDS: ReadonlySet<string> = new Set(bundledPlugins.map((plugin) => plugin.id));

type BundleJsonResult = { ok: true; status: number; json: unknown } | { ok: false; status: number; errorText?: string };

type BundleBytesResult =
  | { ok: true; status: number; bytes: Uint8Array }
  | { ok: false; status: number; errorText?: string };

/**
 * A computer linked to the person's Po Cloud account: HTTP and the host protocol go through Po Cloud with their
 * sign-in. There are no pairing keys, so nothing here can show a Face ID step-up.
 */
export interface CloudComputerSession {
  hostId: string;
  origin: string;
  sealed: TrustedSession['sealed'];
  openLink: () => Promise<ProtocolLink>;
}
// All host runtimes share one mode source. A disconnected host must not unbind the others.
let liveHosts = 0;
let stopFileLinkModes: (() => void) | undefined;

/** What the current connection lends the host's plugins; absent between a drop and its replacement. */
interface HostPluginLink {
  request: Connection['request'];
  readBundleJson: (target: string, signal?: AbortSignal) => Promise<BundleJsonResult>;
  readBundleBytes: (target: string, signal?: AbortSignal) => Promise<BundleBytesResult>;
  onRouteRetired: (id: string, revision: number) => void;
  onActivityLoad: (owner: string, state: ActivityLoadState) => void;
  onCompatibility: (issues: readonly PluginCompatibility[]) => void;
  onError: (error: unknown) => void;
  onWarn?: (message: string, ...details: unknown[]) => void;
  isInstalled: () => boolean;
}

interface SelectedSessionCache {
  generationKey: string;
  sourceKey: string;
  descriptor: NativeCompositionDescriptor;
  uncoveredPlugins: readonly string[];
}

/**
 * A computer's plugins outlive its connections. A reconnect lends the next connection the same
 * runtime, so mounted plugins keep running and nothing re-renders as if new; only a forget, a new
 * signer or a closed host stops them.
 */
interface HostPlugins {
  signer: string;
  link?: HostPluginLink;
  updates: ReturnType<typeof createNativeBundleUpdates>;
  /** What Settings shows for this computer's bundle: a waiting update and the kept version. */
  versions: Store<NativeBundleVersions>;
  plugins: ReturnType<typeof createPluginRuntime>;
  modelContext: ReturnType<typeof createWebMcpSimulator>;
  compositions: Map<string, SessionNativeComposition>;
  advertisedSessionRoutes: Map<string, { manifestUrl: string; rawAssetBaseUrl: string }>;
  selectedSessions: Map<string, SelectedSessionCache>;
  sessionMounts: Map<string, WebPluginMount>;
  inheritedOnlySessions: Map<string, WebPluginMount>;
  boundSessions: Set<string>;
  mountedWorkspaces: Set<string>;
}

type NativeVoiceRuntime = Pick<WebPluginRuntime, 'nativeAudio' | 'nativeRealtime' | 'runNativeVoice'>;
let appVoice: NativeVoiceRuntime | undefined;

/** Session lifecycles across computers share the same hardware owner as native slots. */
export function bindAppVoice(voice: NativeVoiceRuntime) {
  appVoice = voice;
  return () => {
    if (appVoice === voice) appVoice = undefined;
  };
}

const keptPlugins = new Map<string, HostPlugins>();

function stopHostPlugins(
  kept: HostPlugins,
  onError?: (error: unknown) => void,
  warn: (message: string, ...details: unknown[]) => void = (message, ...details) =>
    nativeLogger.warn(message, ...details),
): void {
  kept.link = undefined;
  const report = (error: unknown) => {
    if (onError) onError(error);
    else warn('Native plugin teardown failed:', error);
  };
  try {
    kept.plugins.stop(false);
  } catch (error) {
    report(error);
  }
  try {
    kept.updates.close();
  } catch (error) {
    report(error);
  }
  try {
    kept.modelContext.dispose();
  } catch (error) {
    report(error);
  }
}

function linked(kept: HostPlugins): HostPluginLink {
  if (!kept.link) throw new Error(t('native.live.reconnecting', 'Po on this computer is reconnecting.'));
  return kept.link;
}

function createHostPlugins(host: HostRecord): HostPlugins {
  const compositions = new Map<string, SessionNativeComposition>();
  const manifestRechecks = new Map<string, Promise<BundleJsonResult>>();
  // Phones have no browser WebMCP, so plugin tools (such as Author's canvas) register on the in-app simulator.
  const modelContext = createWebMcpSimulator();
  const kept = { signer: host.signer.publicKey } as HostPlugins;
  const ownsSession = (sessionId: string) => splitHostId(sessionId)?.hostId === host.id;
  const updates = createNativeBundleUpdates({
    hostId: host.id,
    signerPublicKey: host.signer.publicKey,
    async fetchComposition(descriptor, entryPath, signal) {
      const { readBundleJson, readBundleBytes } = linked(kept);
      const manifest = await readBundleJson(descriptor.manifestUrl, signal);
      if (!manifest.ok) {
        throw Object.assign(new Error(`Composition ${descriptor.id} manifest is unavailable.`), {
          status: manifest.status,
          diagnostic: {
            target: descriptor.manifestUrl,
            status: manifest.status,
            id: descriptor.id,
            revision: descriptor.revision,
          },
        });
      }
      const assetTarget = `${descriptor.rawAssetBaseUrl.replace(/\/+$/u, '')}${entryPath}`;
      const asset = await readBundleBytes(assetTarget, signal);
      if (!asset.ok) {
        throw Object.assign(new Error(`Composition ${descriptor.id} module ${entryPath} is unavailable.`), {
          status: asset.status,
          diagnostic: {
            target: assetTarget,
            status: asset.status,
            id: descriptor.id,
            revision: descriptor.revision,
            entryPath,
          },
        });
      }
      return { signed: manifest.json, source: asset.bytes };
    },
    async fetchManifest(descriptor, signal) {
      const { readBundleJson } = linked(kept);
      const manifest = await readBundleJson(descriptor.manifestUrl, signal);
      if (!manifest.ok) {
        throw Object.assign(new Error(`Composition ${descriptor.id} manifest is unavailable.`), {
          status: manifest.status,
          diagnostic: {
            target: descriptor.manifestUrl,
            status: manifest.status,
            id: descriptor.id,
            revision: descriptor.revision,
          },
        });
      }
      return manifest.json;
    },
    async fetchAsset(descriptor, entryPath, signal) {
      const { readBundleBytes } = linked(kept);
      const assetTarget = `${descriptor.rawAssetBaseUrl.replace(/\/+$/u, '')}${entryPath}`;
      const asset = await readBundleBytes(assetTarget, signal);
      if (!asset.ok) {
        throw Object.assign(new Error(`Composition ${descriptor.id} module ${entryPath} is unavailable.`), {
          status: asset.status,
          diagnostic: {
            target: assetTarget,
            status: asset.status,
            id: descriptor.id,
            revision: descriptor.revision,
            entryPath,
          },
        });
      }
      return asset.bytes;
    },
    onError(error) {
      const owner = kept.link?.isInstalled() ? 'catalog-partial' : 'catalog';
      kept.link?.onActivityLoad(owner, {
        loading: false,
        error:
          error instanceof Error
            ? error.message
            : t('native.live.cachedUnavailable', 'Cached activity is unavailable.'),
      });
      kept.link?.onError(error);
    },
  });
  const plugins = createPluginRuntime({
    hostId: host.id,
    cache: updates.cache,
    bundled: BUNDLED_IDS,
    hostModules: host.id === undefined ? hostModules : hostModulesForHost(host.id, host.signer.publicKey),
    onCompatibility(issues) {
      kept.link?.onCompatibility(issues);
    },
    runtime: {
      ...environmentSwitchRecovery(host),
      ...appVoice,
      qualifySessionId: (id) => (host.id === undefined ? id : qualifyHostId(host.id, localHostId(host.id, id))),
      localSessionId: (id) => (host.id === undefined ? id : localHostId(host.id, id)),
      sendSessionFrame: (sessionId, frame) => {
        if (!whenConnected(sessionId, () => sendFrame(sessionId, frame))) {
          if (kept.link?.onWarn) kept.link.onWarn('Dropped a plugin frame: the session protocol is not connected.');
          else nativeLogger.warn('Dropped a plugin frame: the session protocol is not connected.');
        }
      },
      sendHubFrame: (frame) =>
        host.id === undefined ? sendHubFrame(frame) : transportForHost(host.id).sendHubFrame(frame),
      requestWithStepUp: (input, init) =>
        (host.id === undefined ? hostApiTransport : apiTransportForHost(host.id))(input, init),
      invokeServerMethod: (...args) =>
        host.id === undefined ? invokeServerMethod(...args) : transportForHost(host.id).invokeServerMethod(...args),
      onHubConnected: (listener) =>
        host.id === undefined ? onHubConnected(listener) : transportForHost(host.id).onHubConnected(listener),
      acquireModelContext: async () => ({ kind: 'simulator', modelContext }),
      modes: sessionModes,
      composerActorId: (id) => (kept.link && ownsSession(id) ? composerActorId(id) : undefined),
      composerSubmitBinding: (id) => (kept.link && ownsSession(id) ? composerSubmitBinding(id) : undefined),
      onBeforeComposerSubmit: (listener) =>
        onBeforeComposerSubmit((input) => {
          const link = kept.link;
          if (!link || !ownsSession(input.sessionId)) return;
          const accepted = listener(input);
          return (
            accepted &&
            (() => {
              if (kept.link === link) accepted();
            })
          );
        }),
      onComposerSubmitted,
      onCaptureStatus,
    },
    async fetchComposition(descriptor, entryPath, mount) {
      const primary = updates.publicationRoute(descriptor.id, descriptor.revision) ?? compositions.get(descriptor.id);
      const fallback = mount?.scope === 'session' ? kept.advertisedSessionRoutes.get(mount.sessionId) : undefined;
      if (!primary && !fallback) throw new Error(`Composition ${descriptor.id} is not advertised by the host.`);
      const link = linked(kept);
      const fetchAssetFrom = async (route: { rawAssetBaseUrl: string }) => {
        const assetTarget = `${route.rawAssetBaseUrl.replace(/\/+$/u, '')}${entryPath}`;
        return link.readBundleBytes(assetTarget);
      };
      const tryDistinctFallback = async (): Promise<Uint8Array | undefined> => {
        if (!fallback || (primary && fallback.rawAssetBaseUrl === primary.rawAssetBaseUrl)) return undefined;
        try {
          const result = await fetchAssetFrom(fallback);
          return result.ok ? result.bytes : undefined;
        } catch {
          return undefined;
        }
      };
      if (!primary) {
        const result = await fetchAssetFrom(fallback!);
        if (result.ok) return { signed: undefined as unknown, source: result.bytes };
        throw Object.assign(new Error(`Composition ${descriptor.id} module ${entryPath} is unavailable.`), {
          status: result.status,
          diagnostic: { id: descriptor.id, revision: descriptor.revision, entryPath, status: result.status },
        });
      }
      try {
        const asset = await fetchAssetFrom(primary);
        if (asset.ok) return { signed: undefined as unknown, source: asset.bytes };
        if (asset.status === 404) {
          if (asset.errorText === 'Plugin generation not found.') {
            link.onRouteRetired(descriptor.id, descriptor.revision);
            const recovered = await tryDistinctFallback();
            if (recovered) return { signed: undefined as unknown, source: recovered };
            throw Object.assign(new Error(`Composition ${descriptor.id} module ${entryPath} is unavailable.`), {
              status: 404,
              diagnostic: {
                id: descriptor.id,
                revision: descriptor.revision,
                entryPath,
                status: 404,
                reason: 'generation-not-found',
              },
            });
          }
          if (asset.errorText === 'Plugin asset not found.') {
            throw Object.assign(new Error(`Composition ${descriptor.id} module ${entryPath} is unavailable.`), {
              status: 404,
              diagnostic: {
                id: descriptor.id,
                revision: descriptor.revision,
                entryPath,
                status: 404,
                reason: 'asset-not-found',
              },
            });
          }
          // Ambiguous 404: run one coalesced manifest recheck per (id, revision).
          const recheckKey = `${descriptor.id}:${String(descriptor.revision)}`;
          let recheck = manifestRechecks.get(recheckKey);
          if (!recheck) {
            recheck = link.readBundleJson(primary.manifestUrl).finally(() => {
              if (manifestRechecks.get(recheckKey) === recheck) manifestRechecks.delete(recheckKey);
            });
            manifestRechecks.set(recheckKey, recheck);
          }
          const manifestResult = await recheck;
          if (!manifestResult.ok && manifestResult.status === 404) {
            link.onRouteRetired(descriptor.id, descriptor.revision);
            const recovered = await tryDistinctFallback();
            if (recovered) return { signed: undefined as unknown, source: recovered };
          }
          throw Object.assign(new Error(`Composition ${descriptor.id} module ${entryPath} is unavailable.`), {
            status: 404,
            diagnostic: {
              id: descriptor.id,
              revision: descriptor.revision,
              entryPath,
              status: 404,
              reason: 'ambiguous-404',
            },
          });
        }
        if (asset.status !== 401 && asset.status !== 403) {
          const recovered = await tryDistinctFallback();
          if (recovered) return { signed: undefined as unknown, source: recovered };
        }
        throw Object.assign(new Error(`Composition ${descriptor.id} module ${entryPath} is unavailable.`), {
          status: asset.status,
          diagnostic: { id: descriptor.id, revision: descriptor.revision, entryPath, status: asset.status },
        });
      } catch (error) {
        const status =
          typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number'
            ? error.status
            : undefined;
        const message = error instanceof Error ? error.message : String(error);
        if (status === undefined && !/signature|digest|refused|mismatch|401|403/iu.test(message)) {
          const recovered = await tryDistinctFallback();
          if (recovered) return { signed: undefined as unknown, source: recovered };
        }
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      }
    },
  });
  return Object.assign(kept, {
    updates,
    versions: new Store<NativeBundleVersions>({ pending: false, held: false }),
    plugins,
    modelContext,
    compositions,
    advertisedSessionRoutes: new Map<string, { manifestUrl: string; rawAssetBaseUrl: string }>(),
    selectedSessions: new Map<string, SelectedSessionCache>(),
    sessionMounts: new Map<string, WebPluginMount>(),
    inheritedOnlySessions: new Map<string, WebPluginMount>(),
    boundSessions: new Set<string>(),
    mountedWorkspaces: new Set<string>(),
  });
}

/** The kept plugins of a paired computer, replaced when its signer changed. A legacy record keeps none. */
function hostPluginsFor(host: HostRecord, warn?: (message: string, ...details: unknown[]) => void): HostPlugins {
  if (host.id === undefined) return createHostPlugins(host);
  // Every start, so a computer linked to an account after pairing joins that person's computers.
  noteHostOwner(host.id, host.person, hostDisplayName(host));
  const previous = keptPlugins.get(host.id);
  if (previous?.signer === host.signer.publicKey) return previous;
  if (previous) stopHostPlugins(previous, undefined, warn);
  const kept = createHostPlugins(host);
  keptPlugins.set(host.id, kept);
  return kept;
}

export interface ActivityLoadState {
  loading: boolean;
  error?: string;
  compatibility?: readonly PluginCompatibility[];
}

export interface LiveRuntime {
  discardCloudReturn?(): void;
  /** Recheck an expired Cloud focus against a newly authenticated account. */
  resumeCloudSession?(account: import('../services/cloudHosts').CloudHostRecord): Promise<string | undefined>;
  /**
   * Settles once the last installed host UI and templates from disk are mounted, or found missing, before any network
   * answer. Workspace and session plugins keep mounting after it.
   */
  readonly cached?: Promise<void>;
  /** Host-wide compact summaries, independent of focused session subscriptions. */
  readonly home: HomeReader;
  /** Independent filtered reader for attention views. */
  readonly attentionHome?: HomeReader;
  /** Focuses one session (protocol attach, hub subscribe, session composition) or none. */
  open(sessionId: string | null): void;
  watchChildSessionTranscript?(id: string): () => void;
  holdSessionChannels?: typeof holdSessionChannels;
  /** Starts a stopped session again, as the cockpit's "Wake session" does. */
  wake(sessionId: string, options?: { silent?: boolean }): Promise<void>;
  /** Workspace files matching an `@` query, from the same hub route the cockpit searches. */
  searchFiles(sessionId: string, query: string): Promise<string[]>;
  retryActivity(sessionId: string): void;
  /** Settings actions on this computer's bundle; each reloads the computer's plugins at once. Cloud runtimes have none. */
  readonly bundle?: {
    readonly versions: Store<NativeBundleVersions>;
    installPending(): Promise<void>;
    swapPrevious(): Promise<void>;
  };
  readonly hasVoiceSession: boolean;
  close(options?: { preserveHost?: boolean }): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function abortError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error('The request was aborted.');
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal.reason));
  return Effect.runPromise(
    Effect.callback<T, unknown>((resume) => {
      const onAbort = () => resume(Effect.fail(abortError(signal.reason)));
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resume(Effect.succeed(value));
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          resume(Effect.fail(error));
        },
      );
      return Effect.sync(() => {
        signal.removeEventListener('abort', onAbort);
      });
    }),
  );
}

/** Wires connection, hub frames, session runtime and native compositions for one trusted or Cloud-linked session. */
export function startLiveRuntime(
  session: TrustedSession | CloudComputerSession | Promise<TrustedSession>,
  host: HostRecord,
  onReconnectNeeded: () => void,
  receiveActivityLoad: (owner: string, state: ActivityLoadState) => void = () => {},
  options: {
    observeCompositions?: (body: unknown, request: (request: SealedHttpRequest) => Promise<Response>) => void;
    onUpdateRequired?: () => void;
    onBundleUpdate?: (choice: NativeBundleUpdateChoice) => void;
    onSummariesLoaded?: () => void;
    onFeedLost?: () => void;
    onFeedStalled?: () => void;
    onPluginCompatibility?: (issues: readonly PluginCompatibility[]) => void;
    /** Network-authenticated host id, not the phone's local pairing record id. */
    federationHostId?: string;
    /** The app's shared foreground source; without one this runtime listens for itself. */
    lifecycle?: AppLifecycle;
    /** Optional logger for warning messages; falls back to console.warn when omitted. */
    warn?: (message: string, ...details: unknown[]) => void;
  } = {},
): LiveRuntime {
  const cloudComputer = !(session instanceof Promise) && 'openLink' in session;
  const lifecycle = options.lifecycle ?? createAppLifecycle(AppState);
  const logWarn = (message: string, ...details: unknown[]) => {
    if (options.warn) options.warn(message, ...details);
    else nativeLogger.warn(message, ...details);
  };
  // Relay titles expire with the live admission, never hydrate them from a paired snapshot.
  const snapshotLease = cloudComputer ? undefined : hostSnapshots.open(host);
  const savedSnapshot = snapshotLease?.read();
  const lastKnown: HostSnapshot = {
    sessions: savedSnapshot?.sessions ?? [],
    workspaces: savedSnapshot?.workspaces ?? [],
  };
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
  let lastPersistedJson: string | undefined;
  const flushPersist = () => {
    if (persistTimer !== undefined) {
      clearTimeout(persistTimer);
      persistTimer = undefined;
    }
    try {
      const canonical = JSON.stringify(lastKnown);
      if (canonical === lastPersistedJson) return;
      snapshotLease?.write(lastKnown);
      lastPersistedJson = canonical;
    } catch (error) {
      logWarn('Last-known summaries could not be saved:', error);
    }
  };
  const persist = () => {
    if (!snapshotLease || persistTimer !== undefined) return;
    persistTimer = setTimeout(flushPersist, 0);
  };
  const owned = (id: string) => host.id === undefined || splitHostId(id)?.hostId === host.id;
  const hasVoiceSession = () => [...heldVoiceSessions.state.keys()].some(owned);
  const hostPath = (sessionId: string, suffix: string) => {
    const path = `${sessionApiPath(sessionId)}${suffix}`;
    return host.id === undefined ? path : hostApiPath(host.id, path);
  };
  const registry = host.id === undefined ? undefined : webPluginRegistryForHost(host.id);
  if (host.id !== undefined && sessionsStore.state.activeId === null) activateWebPluginHost(host.id);
  const disconnectHostCaptures = () => {
    for (const id of Object.keys(sessionsStore.state.byId)) if (owned(id)) disconnectCaptures(id);
  };
  const activityLoads = new Map<string, ActivityLoadState>();
  const loadEpochs = new Map<string, number>();
  const onActivityLoad = (owner: string, state: ActivityLoadState) => {
    const previous = activityLoads.get(owner);
    if (previous?.loading === state.loading && previous.error === state.error) return;
    activityLoads.set(owner, state);
    receiveActivityLoad(owner, state);
  };
  const clearActivityLoad = (owner: string) => {
    loadEpochs.set(owner, (loadEpochs.get(owner) ?? 0) + 1);
    onActivityLoad(owner, { loading: false });
  };
  const clearLoadingActivityLoads = () => {
    for (const [owner, state] of activityLoads) if (state.loading) clearActivityLoad(owner);
  };
  const clearAllActivityLoads = () => {
    for (const owner of activityLoads.keys()) clearActivityLoad(owner);
  };
  let focused: string | null = null;
  const channelRegistry = registry ?? webPluginRegistryForHost();
  const snapshots = new Map<string, Map<string, { raw: unknown; frame: Record<string, unknown> }>>();
  const admitted = (id: string) => {
    const meta = sessionsStore.state.byId[id];
    return !closed && owned(id) && !!meta && meta.attach !== 'refused';
  };
  let subscribed = new Set<string>();
  let workspaceIds = new Set<string>();
  let catalogWaitingForSignIn = false;
  const savedWindows = new Map<string, ReturnType<typeof createPagedTranscript>>();
  const savedReaders = new Map<string, { pause(): void; resume(): void; refs: number }>();
  let historyOffline = false;
  let ready = false;
  let closed = false;
  const canConnect = () => lifecycle.active() || hasVoiceSession();
  // A replacement that came due in the background runs on return, so no reconnect starts while Po is away.
  let replaceOnReturn = false;
  let reconnectCeiling: ReturnType<typeof setTimeout> | undefined;
  const clearReconnectCeiling = () => {
    if (reconnectCeiling !== undefined) clearTimeout(reconnectCeiling);
    reconnectCeiling = undefined;
    replaceOnReturn = false;
  };
  let firstFeed: ReturnType<typeof setTimeout> | undefined;
  const clearFirstFeed = () => {
    if (firstFeed !== undefined) clearTimeout(firstFeed);
    firstFeed = undefined;
  };
  const replaceConnection = () => {
    catalogWaitingForSignIn = false;
    clearReconnectCeiling();
    clearFirstFeed();
    if (closed) return;
    clearLoadingActivityLoads();
    disconnectHostCaptures();
    onReconnectNeeded();
  };
  const replaceWhenVisible = () => {
    if (canConnect()) replaceConnection();
    else replaceOnReturn = true;
  };
  const readHome: Parameters<typeof createHomeReader>[0] = (request, signal) => {
    if (!ready) throw new Error('Home summaries are not connected.');
    return connection!.hub.readHome(request, signal);
  };
  // A QR pin admits a connection, not a persisted account's Home. Verify locally
  // in parallel with connection setup and fence this lease on either owner change.
  const person = host.person;
  const ownerEpoch = () => sessionsStore.state.hostAuthOwnerEpochs?.[host.id ?? 'default'] ?? 0;
  const homeScope = (() => {
    if (!person?.issuer || !person.subject || !host.trustedDeviceId || !host.signer.publicKey) return undefined;
    const { issuer, subject } = person;
    const generation = accountGeneration.state;
    const epoch = ownerEpoch();
    const verified = selectedIdentityIssuer()
      .then(async (selected) => {
        if (selected !== issuer) return false;
        const local = await loadLocalAccount(issuer);
        return local?.issuer === issuer && local.subject === subject;
      })
      .catch(() => false);
    return {
      hostId: host.id,
      ownerEpoch: epoch,
      authorityKey: JSON.stringify([
        issuer,
        subject,
        host.trustedDeviceId,
        host.signer.publicKey,
        host.enrollmentGeneration,
        epoch,
      ]),
      verified,
      current: () => !closed && generation === accountGeneration.state && epoch === ownerEpoch(),
    };
  })();
  const home = createHomeReader(readHome, homeScope);
  const attentionHome = createHomeReader(readHome, homeScope);
  const stopHomeAccount =
    homeScope &&
    accountGeneration.subscribe(() => {
      home.clear();
      attentionHome.clear();
    });
  const reportMountFailure = (error: unknown, meta?: Record<string, unknown>) => {
    const message = error instanceof Error ? error.message : String(error);
    const attached =
      meta ??
      (typeof error === 'object' && error !== null && 'diagnostic' in error
        ? (error as { diagnostic?: Record<string, unknown> }).diagnostic
        : undefined);
    if (attached) logWarn('Native composition refused:', message, attached);
    else logWarn('Native composition refused:', message);
  };

  const completionTabs = createToolCompletionTabs(openTransientTab);
  // Completion effects follow the live protocol stream, not a history page's revision or viewport.
  const applyToolFrame = (sessionId: string, frame: Record<string, unknown>, replay: boolean) => {
    if (closed || !owned(sessionId)) return;
    completionTabs.apply(sessionId, frame, replay, sessionStoreFor(sessionId).state.statuses);
  };
  // Share one pending display callback across this host's sessions. Capture
  // and channel consumers still receive every frame synchronously.
  const pendingTails = new Set<() => void>();
  let tailTick: number | undefined;
  const flushTails = () => {
    if (tailTick !== undefined) cancelAnimationFrame(tailTick);
    tailTick = undefined;
    const updates = [...pendingTails];
    pendingTails.clear();
    for (const flush of updates) flush();
  };
  const scheduleTail = (flush: () => void) => {
    pendingTails.add(flush);
    tailTick ??= requestAnimationFrame(flushTails);
  };
  const applyPresentationFrame = (sessionId: string, frame: Record<string, unknown>, replay: boolean) => {
    if (closed || !owned(sessionId)) return;
    const coalesce = !replay && frame.type === 'message_update' && lifecycle.active();
    applySessionFrame(sessionId, frame, coalesce ? { replay, scheduleTail } : { replay });
    if (!replay) applyCaptureFrame(sessionId, frame);
    dispatchChannelFrame({ ...frame, sessionId });
    if (replay || sessionId !== sessionsStore.state.activeId) return;
    // As the cockpit does: a select the options sheet asked for is claimed by it, and the cost and
    // session facts the composer shows are re-read when a message ends, the run settles, or a
    // domain switch rebuilds the skill catalog.
    if (frame.type === 'extension_ui_request' && frame.method === 'select')
      claimDialogMenu(typeof frame.id === 'string' ? frame.id : '');
    if (
      frame.type === 'entry_appended' &&
      isRecord(frame.entry) &&
      frame.entry.type === 'custom' &&
      frame.entry.customType === RESOURCE_CATALOG_ENTRY_TYPE
    )
      whenConnected(sessionId, () => refreshSessionFacts(sessionId));
    if (frame.type === 'message_end') whenConnected(sessionId, () => refreshSessionStats(sessionId));
    if (frame.type === 'agent_settled') {
      clearPendingMenu();
      whenConnected(sessionId, () => refreshSessionFacts(sessionId));
    }
  };

  /** The focused session and every session a view holds keep their extension channels. */
  const suppressedWatchIds = new Set<string>();
  const eligibleSessions = new Set<string>();
  let remountingCount = 0;
  let catalogEpoch = 0;
  const beginCatalogOp = () => {
    const myEpoch = ++catalogEpoch;
    return () => !closed && myEpoch === catalogEpoch;
  };

  const syncSubscription = () => {
    if (closed || !ready) return;
    if (remountingCount > 0) return;
    const candidates = new Set([...heldSessionChannels.state.keys()].filter(owned));
    if (focused !== null) candidates.add(focused);
    const watched = new Set<string>();
    for (const id of candidates) {
      const summary = sessionsStore.state.byId[id]?.summary;
      if (admitted(id) && summary !== undefined && summary.dormant !== true && !suppressedWatchIds.has(id)) {
        watched.add(id);
      }
    }
    for (const sessionId of subscribed)
      if (!watched.has(sessionId)) {
        snapshots.delete(sessionId);
        endSessionReplay(sessionId);
      }
    subscribed = watched;
    connection!.hub.watchSessions(watched);
    const selectedTypes = new Map<string, readonly string[]>();
    for (const [sessionId, counts] of heldSessionChannelTypes?.state ?? []) {
      if (!owned(sessionId)) continue;
      const summary = sessionsStore.state.byId[sessionId]?.summary;
      if (summary === undefined || summary.dormant === true || suppressedWatchIds.has(sessionId)) continue;
      const types = [...counts.keys()];
      if (types.length > 0) selectedTypes.set(sessionId, types);
    }
    connection!.hub.watchSelectedChannels?.(selectedTypes);
  };

  const refreshSessionChannels = (sessionIds: readonly string[]) => {
    if (closed || !ready || remountingCount > 0 || sessionIds.length === 0) return;
    const toDrop = sessionIds.filter((id) => subscribed.has(id));
    if (toDrop.length === 0) return;
    const reduced = new Set(subscribed);
    for (const id of toDrop) reduced.delete(id);
    connection!.hub.watchSessions(reduced);
    syncSubscription();
  };

  const unmountWorkspaceSafe = (workspaceId: string) => {
    try {
      plugins.unmount({ scope: 'workspace', workspaceId });
    } catch (error) {
      reportMountFailure(error, { owner: `workspace:${workspaceId}` });
    } finally {
      mountedWorkspaces.delete(workspaceId);
      clearActivityLoad(`workspace:${workspaceId}`);
      clearActivityLoad(`workspace-partial:${workspaceId}`);
      failedOwners.delete(`workspace:${workspaceId}`);
      home.clear();
      attentionHome.clear();
    }
  };

  const dropSession = (sessionId: string) => {
    home.clear();
    attentionHome.clear();
    disconnectCaptures(sessionId);
    dropSessionStore(sessionId);
    dropThreads(sessionId);
    dropTransientTabs(sessionId);
    if (focused === sessionId) openSession(null);
    const target = sessionMounts.get(sessionId) ?? inheritedOnlySessions.get(sessionId);
    try {
      if (target) plugins.unmount(target);
    } catch (error) {
      reportMountFailure(error, { owner: `session:${sessionId}` });
    } finally {
      sessionMounts.delete(sessionId);
      selectedSessions.delete(sessionId);
      inheritedOnlySessions.delete(sessionId);
      advertisedSessionRoutes.delete(sessionId);
      boundSessions.delete(sessionId);
      eligibleSessions.delete(sessionId);
      waitingForCatalog.delete(`session:${sessionId}`);
      failedOwners.delete(`session:${sessionId}`);
      clearActivityLoad(`session:${sessionId}`);
      (registry?.removeSessionWebPlugins ?? removeSessionWebPlugins)(sessionId);
      subscribed.delete(sessionId);
    }
  };

  const kept = hostPluginsFor(host, logWarn);
  const {
    updates,
    plugins,
    compositions,
    advertisedSessionRoutes,
    selectedSessions,
    sessionMounts,
    inheritedOnlySessions,
    boundSessions,
    mountedWorkspaces,
  } = kept;
  const waitingForCatalog = new Set<string>();
  const failedOwners = new Map<string, { target: WebPluginMount; attemptedRouteGen: number }>();
  const retriedForRouteGen = new Map<string, number>();
  const retiredRouteRefreshes = new Set<string>();
  const requestedCoverageFor = new Set<string>();
  let installed = false;

  const connect = (session: TrustedSession | CloudComputerSession): Connection => {
    const cloud = 'openLink' in session;
    if (!cloud && (host.tlsCertificateSha256 || host.relayRoute || host.tailcat) && !session.lanTransport)
      throw new Error(
        host.relayRoute
          ? 'The relay session has no relay transport.'
          : host.tailcat
            ? 'The Tailcat session has no Tailcat transport.'
            : 'The LAN session has no pinned WebSocket transport.',
      );
    clearFirstFeed();
    firstFeed = setTimeout(() => {
      firstFeed = undefined;
      if (closed) return;
      options.onFeedStalled?.();
      // Recover actively from pong-only or initial-bind stalls instead of parking in feedStalled.
      if (!ready && reconnectCeiling === undefined) replaceWhenVisible();
    }, 15_000);
    return createConnection({
      hostId: host.id,
      ...(cloud
        ? { openLink: session.openLink }
        : {
            http: session.http,
            channels: session.channels,
            // React Native's WebSocket takes (url, protocols, { headers }); the DOM lib typing omits the third argument.
            Socket: session.lanTransport?.Socket ?? (WebSocket as unknown as NativeSocketConstructor),
          }),
      sealed: session.sealed,
      onAccess: (rights) => applySessionInteractions(rights, host.id),
      onLifecycle: (snapshots) => applySessionLifecycleSnapshot(snapshots, host.id),
      onSessions(sessions) {
        if (closed) return;
        clearFirstFeed();
        clearReconnectCeiling();
        lastKnown.sessions = sessions;
        persist();
        const present = new Set(sessions.map((summary) => summary.id));
        for (const sessionId of Object.keys(sessionsStore.state.byId))
          if (owned(sessionId) && !present.has(sessionId)) dropSession(sessionId);
        applySessionsSnapshot({ sessions }, host.id);
        reconcileChildren();
        options.onSummariesLoaded?.();
        if (!ready) {
          ready = true;
          if (home.store.state.supported === true) home.resume();
          else home.setSupported(true);
          if (attentionHome.store.state.supported === true) attentionHome.resume();
          else attentionHome.setSupported(true);
          resubscribeThreads();
        }
        // Session metadata may arrive after navigation, or change when a session wakes.
        if (focused !== null) applyFocus();
        if (historyOffline) {
          historyOffline = false;
          for (const reader of savedReaders.values()) reader.resume();
        }
        for (const id of Array.from(eligibleSessions)) {
          if (id !== focused) void reconcileSessionMount(id);
        }
        syncSubscription();
      },
      // The session list groups by workspace.
      onWorkspaces(workspaces) {
        if (closed) return;
        lastKnown.workspaces = workspaces;
        persist();
        const present = new Set(workspaces.map((workspace) => workspace.id));
        for (const workspaceId of workspaceIds) {
          if (present.has(workspaceId)) continue;
          unmountWorkspaceSafe(workspaceId);
        }
        workspaceIds = present;
        applyWorkspacesSnapshot({ workspaces }, host.id);
      },
      onNotice(sessionId, frame) {
        if (
          (options.federationHostId ?? host.federationHostId) &&
          frame.type === 'po/federation/work-paused' &&
          typeof frame.workId === 'string' &&
          typeof frame.grantId === 'string' &&
          (frame.reason === 'refresh-refused' || frame.reason === 'grant-expired')
        ) {
          void receiveGrantPause(
            frame as unknown as FederationWorkPaused,
            (options.federationHostId ?? host.federationHostId)!,
          ).catch((error: unknown) => logWarn('Shared work notice unavailable:', error));
        }
        if (frame.type !== 'extension_ui_request' && sessionId !== sessionsStore.state.activeId)
          applyPresentationFrame(sessionId, frame, false);

        // Drive foreground native in-app banners directly from the authenticated live hub stream
        // and send recipient-bound delivery acknowledgements.
        const localId = localHostId(host.id, sessionId);
        if (frame.type === 'entry_appended') {
          const entry = frame.entry as { id?: unknown; customType?: unknown; data?: unknown } | undefined;
          const data = entry?.data;
          if (entry?.customType === PO_NOTIFICATION_ENTRY_TYPE && isPoNotificationEntryData(data)) {
            const category = classifyNotificationAlert({ source: 'entry', entry: data });
            if (category !== 'none') {
              const entryId =
                typeof entry.id === 'string' && entry.id.trim()
                  ? entry.id.trim()
                  : `${data.ref?.kind ?? 'notice'}:${data.ref?.id ?? data.timestamp ?? Date.now()}`;
              const eventKey = notificationEntryEventKey(localId, entryId);
              const refKind =
                data.ref?.kind === 'question' ||
                data.ref?.kind === 'approval' ||
                data.ref?.kind === 'feedback' ||
                data.ref?.kind === 'idle-feedback' ||
                data.ref?.kind === 'message'
                  ? data.ref.kind
                  : undefined;
              const outcome = presentNativeForegroundNotice({
                hostRef: host.id,
                sessionId: localId,
                title:
                  data.title ||
                  (category === 'approvals'
                    ? t('approval.notice.title', 'Approval needed')
                    : t('notification.input.title', 'Input needed')),
                body: data.body,
                ...(refKind && data.ref?.id ? { refKind, refId: data.ref.id } : {}),
                eventKey,
              });
              if (outcome === 'visible' || outcome === 'presented') {
                connection?.hub.ackNotificationDelivery?.(sessionId, eventKey);
              }
            }
          }
        } else if (
          frame.type === 'extension_ui_request' &&
          typeof frame.id === 'string' &&
          frame.id.trim() &&
          sessionsStore.state.byId[sessionId]?.summary.phase === 'turn'
        ) {
          const eventKey = notificationDialogEventKey(localId, frame.id);
          const body =
            [frame.title, frame.message].find(
              (value): value is string => typeof value === 'string' && !!value.trim(),
            ) ?? t('notification.question.waiting', 'A question is waiting for your answer.');
          const outcome = presentNativeForegroundNotice({
            hostRef: host.id,
            sessionId: localId,
            title: t('notification.input.title', 'Input needed'),
            body,
            refKind: 'question',
            refId: frame.id,
            eventKey,
          });
          if (outcome === 'visible' || outcome === 'presented') {
            connection?.hub.ackNotificationDelivery?.(sessionId, eventKey);
          }
        }
      },
      onThreadFrame(sessionId, threadId, frame) {
        if (!applyThreadTranscriptFrame(sessionId, threadId, frame))
          applySessionFrame(threadStoreKey(sessionId, threadId), frame);
      },
      // Any other channel frame may belong to a plugin.
      onChannel(frame) {
        const { sessionId, type, payload } = frame;
        if (typeof sessionId !== 'string' || typeof type !== 'string') {
          plugins.dispatch(frame);
          return;
        }
        if (!admitted(sessionId)) return;
        const source = isRecord(payload) ? payload.sessionId : undefined;
        if (typeof source === 'string' && source !== sessionId && source !== splitHostId(sessionId)?.localId) return;
        const normalized =
          typeof source === 'string' && source !== sessionId
            ? { ...frame, payload: { ...(payload as Record<string, unknown>), sessionId } }
            : frame;
        plugins.dispatch(normalized);
        if (!subscribed.has(sessionId)) return;
        if (payload === undefined || channelRegistry.isEphemeralChannel(sessionId, type)) {
          snapshots.get(sessionId)?.delete(type);
          dispatchSessionChannelFrame(normalized);
          return;
        }
        const latest = snapshots.get(sessionId) ?? new Map<string, { raw: unknown; frame: Record<string, unknown> }>();
        if (latest.has(type) && latest.get(type)?.raw === payload) return;
        latest.set(type, { raw: payload, frame: normalized });
        snapshots.set(sessionId, latest);
        dispatchSessionChannelFrame(normalized);
      },
      // A republished global or workspace composition swaps in place; the app itself is not reloaded.
      onCompositions() {
        void loadCompositions('changed');
      },
      onReconnectNeeded() {
        snapshots.clear();
        ready = false;
        historyOffline = true;
        for (const reader of savedReaders.values()) reader.pause();
        home.pause();
        attentionHome.pause();
        markSocketClosed(host.id);
        if (closed) return;
        options.onFeedLost?.();
        if (reconnectCeiling === undefined) reconnectCeiling = setTimeout(replaceWhenVisible, 15_000);
      },
      // Re-authenticating cannot help an app older than the server, so this shows the notice and stays down.
      onUpdateRequired() {
        clearFirstFeed();
        clearReconnectCeiling();
        ready = false;
        home.setSupported(null);
        attentionHome.setSupported(null);
        markUpdateRequired(host.id);
        bundleLifetime.abort(new Error('App update required.'));
        clearLoadingActivityLoads();
        disconnectHostCaptures();
        options.onUpdateRequired?.();
      },
    });
  };
  let connection: Connection | undefined;
  const connectionReady =
    session instanceof Promise
      ? session.then((trusted) => {
          if (closed) throw new Error('The host connection was closed.');
          connection = connect(trusted);
          return connection;
        })
      : Promise.resolve((connection = connect(session)));
  const request: Connection['request'] = async (options) => {
    const connected = await awaitWithSignal(connectionReady, options.signal);
    if (closed) throw new Error('The host connection was closed.');
    if (options.signal?.aborted) throw abortError(options.signal.reason);
    return connected.request(options);
  };
  // The phone's warnings and errors go to this host's log sink while it is connected.
  const unbindLogs = bindNativeLogSend(
    (target, body, signal) =>
      request({ method: 'POST', target, headers: [['content-type', 'application/json']], body, signal }),
    host.id,
  );
  const unbindHttpRetired =
    !(session instanceof Promise) && 'sealed' in session && typeof session.sealed.onRetired === 'function'
      ? session.sealed.onRetired(() => {
          if (!closed && !connection?.client.updateRequired) replaceConnection();
        })
      : undefined;
  let unbindAsyncHttpRetired: (() => void) | undefined;
  if (session instanceof Promise) {
    void session
      .then((trusted) => {
        if (closed) return;
        if ('sealed' in trusted && typeof trusted.sealed.onRetired === 'function') {
          unbindAsyncHttpRetired = trusted.sealed.onRetired(() => {
            if (!closed && !connection?.client.updateRequired) replaceConnection();
          });
        }
      })
      .catch((error: unknown) => {
        if (!closed) reportMountFailure(error, { owner: 'sealed-http-retired-listener' });
      });
  }
  const bundleLifetime = new AbortController();
  const readBundle = async (
    target: string,
    mode: 'json' | 'bytes',
    externalSignal?: AbortSignal,
  ): Promise<BundleJsonResult | BundleBytesResult> => {
    const outerSignal = externalSignal
      ? AbortSignal.any([bundleLifetime.signal, externalSignal])
      : bundleLifetime.signal;
    const phaseTimeout = new AbortController();
    const requestSignal = AbortSignal.any([outerSignal, phaseTimeout.signal]);
    type BundlePhase =
      | 'waiting-for-connection'
      | 'waiting-for-queue'
      | 'http-request'
      | 'reading-body'
      | 'http-status'
      | 'verify';
    let phase: BundlePhase = 'waiting-for-connection';
    let phaseTimer: ReturnType<typeof setTimeout> | undefined;
    let bodyMaxTimer: ReturnType<typeof setTimeout> | undefined;
    let finished = false;
    const clearTimers = () => {
      finished = true;
      if (phaseTimer !== undefined) clearTimeout(phaseTimer);
      phaseTimer = undefined;
      if (bodyMaxTimer !== undefined) clearTimeout(bodyMaxTimer);
      bodyMaxTimer = undefined;
    };
    const abortWithTimeout = () => {
      if (target === COMPOSITIONS_ROUTE && phase === 'waiting-for-connection') catalogWaitingForSignIn = true;
      const error = Object.assign(new Error(t('native.live.bundleTimedOut', 'Activity took too long to load.')), {
        diagnostic: { target, phase },
      });
      phaseTimeout.abort(error);
    };
    const armPhaseTimer = (ms: number) => {
      if (finished || requestSignal.aborted) return;
      if (phaseTimer !== undefined) clearTimeout(phaseTimer);
      phaseTimer = setTimeout(abortWithTimeout, ms);
    };
    const enterReadingBody = () => {
      if (finished || requestSignal.aborted) return;
      if (phase !== 'reading-body') {
        phase = 'reading-body';
        bodyMaxTimer = setTimeout(abortWithTimeout, BUNDLE_BODY_MAX_TIMEOUT_MS);
      }
      armPhaseTimer(BUNDLE_BODY_IDLE_TIMEOUT_MS);
    };
    const parseErrorText = (contentType: string | null, bytes: Uint8Array): string | undefined => {
      if (!(contentType ?? '').includes('application/json')) return undefined;
      try {
        const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
        return isRecord(parsed) && typeof parsed.error === 'string' ? parsed.error : undefined;
      } catch {
        return undefined;
      }
    };
    try {
      armPhaseTimer(BUNDLE_REQUEST_TIMEOUT_MS);
      const connected = await awaitWithSignal(connectionReady, requestSignal);
      if (closed) throw new Error('The host connection was closed.');
      if (requestSignal.aborted) throw abortError(requestSignal.reason);

      phase = 'http-request';
      armPhaseTimer(BUNDLE_REQUEST_TIMEOUT_MS);
      const response = await awaitWithSignal(
        connected.request({
          method: 'GET',
          target,
          signal: requestSignal,
          queueWaitMs: BUNDLE_QUEUE_WAIT_TIMEOUT_MS,
          timeoutMs: BUNDLE_BODY_MAX_TIMEOUT_MS,
          onQueued() {
            if (phase === 'http-request') {
              phase = 'waiting-for-queue';
              armPhaseTimer(BUNDLE_QUEUE_WAIT_TIMEOUT_MS);
            }
          },
          onDispatch() {
            phase = 'http-request';
            armPhaseTimer(BUNDLE_REQUEST_TIMEOUT_MS);
          },
          onHeaders() {
            enterReadingBody();
          },
          onBodyProgress() {
            enterReadingBody();
          },
        }),
        requestSignal,
      );
      enterReadingBody();

      let bytes: Uint8Array;
      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const onAbort = () => {
          const reason = abortError(requestSignal.reason);
          void reader
            .cancel(reason)
            .catch((error: unknown) => nativeLogger.debug('Bundle reader cancel failed:', error));
        };
        if (requestSignal.aborted) {
          onAbort();
          reader.releaseLock();
          throw abortError(requestSignal.reason);
        }
        requestSignal.addEventListener('abort', onAbort, { once: true });
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
          for (;;) {
            const step = await awaitWithSignal(reader.read(), requestSignal);
            if (step.done) break;
            const chunk = step.value;
            if (chunk && chunk.byteLength > 0) {
              chunks.push(chunk);
              total += chunk.byteLength;
              enterReadingBody();
            }
          }
        } finally {
          requestSignal.removeEventListener('abort', onAbort);
          reader.releaseLock();
        }
        bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
      } else if (mode === 'bytes' || !response.ok) {
        bytes = new Uint8Array(await awaitWithSignal(response.arrayBuffer(), requestSignal));
      } else {
        const json: unknown = await awaitWithSignal(response.json(), requestSignal);
        return { ok: true, status: response.status, json };
      }

      if (!response.ok) {
        phase = 'http-status';
        return {
          ok: false,
          status: response.status,
          errorText: parseErrorText(response.headers.get('content-type'), bytes),
        };
      }
      if (mode === 'bytes') return { ok: true, status: response.status, bytes };
      const json: unknown = JSON.parse(new TextDecoder().decode(bytes));
      return { ok: true, status: response.status, json };
    } finally {
      clearTimers();
    }
  };
  const readBundleJson = (target: string, signal?: AbortSignal) =>
    readBundle(target, 'json', signal) as Promise<BundleJsonResult>;
  const readBundleBytes = (target: string, signal?: AbortSignal) =>
    readBundle(target, 'bytes', signal) as Promise<BundleBytesResult>;
  kept.link = {
    request,
    readBundleJson,
    readBundleBytes,
    onRouteRetired(id, revision) {
      const key = `${id}:${String(revision)}`;
      if (retiredRouteRefreshes.has(key)) return;
      retiredRouteRefreshes.add(key);
      void loadCompositions('changed');
    },
    onActivityLoad,
    onError: reportMountFailure,
    onWarn: logWarn,
    isInstalled: () => installed,
    onCompatibility(issues) {
      options.onPluginCompatibility?.(issues);
      const formatIssue = (issue: PluginCompatibility): string => {
        if (issue.reason === 'plugin-too-old') {
          return `Update ${issue.pluginId} on your computer${issue.requiredRange ? ` (${issue.requiredRange})` : ''}`;
        }
        if (issue.reason === 'app-too-old' && issue.requiredRange) {
          return `Update Po: ${issue.pluginId} requires ${issue.requiredRange}`;
        }
        return `Update Po: ${issue.pluginId} needs ${issue.module}${issue.export === null ? '' : `.${issue.export}`}`;
      };
      onActivityLoad('compatibility', {
        loading: false,
        ...(issues.length > 0
          ? {
              error: issues.map(formatIssue).join(', '),
              compatibility: issues,
            }
          : {}),
      });
    },
  };
  const retryOwner = async (_owner: string, target: WebPluginMount) => {
    if (closed) return;
    if (target.scope === 'session') {
      if (sessionMounts.get(target.sessionId) !== target) return;
      selectedSessions.delete(target.sessionId);
      const summary = sessionsStore.state.byId[target.sessionId]?.summary;
      if (summary?.dormant) await reconcileSessionMount(target.sessionId, { refresh: true });
      else if (summary?.nativeComposition) await mount(target, summary.nativeComposition);
      return;
    }
    const catalog = await updates.catalog();
    if (!catalog || closed) return;
    if (target.scope === 'host') {
      await mount(target, catalog.nativeHost);
    } else if (mountedWorkspaces.has(target.workspaceId)) {
      const match = catalog.workspaces.find(
        (w) => (host.id === undefined ? w.id : qualifyHostId(host.id, w.id)) === target.workspaceId,
      );
      if (match) await mount(target, match.nativeComposition);
    }
  };
  const scheduleRetryIfRouteAdvanced = (owner: string, target: WebPluginMount, attemptedRouteGen: number) => {
    const currentRouteGen = updates.routeGeneration();
    if (attemptedRouteGen < currentRouteGen && retriedForRouteGen.get(owner) !== currentRouteGen) {
      retriedForRouteGen.set(owner, currentRouteGen);
      void retryOwner(owner, target);
    }
  };
  const mount = async (
    target: WebPluginMount,
    composition: unknown,
    mountOptions?: { remounting?: boolean; guard?: () => boolean },
  ) => {
    const owner =
      target.scope === 'session'
        ? `session:${target.sessionId}`
        : target.scope === 'workspace'
          ? `workspace:${target.workspaceId}`
          : 'host';
    const epoch = (loadEpochs.get(owner) ?? 0) + 1;
    loadEpochs.set(owner, epoch);
    const current = () =>
      !closed &&
      loadEpochs.get(owner) === epoch &&
      (mountOptions?.guard ? mountOptions.guard() : true) &&
      (target.scope !== 'session' || sessionMounts.get(target.sessionId) === target);
    const attemptedRouteGen = updates.routeGeneration();
    try {
      let descriptor: NativeCompositionDescriptor | undefined;
      let sessionUncovered: readonly string[] = [];
      if (target.scope === 'session') {
        if (composition !== undefined) {
          if (
            isRecord(composition) &&
            typeof composition.manifestUrl === 'string' &&
            typeof composition.rawAssetBaseUrl === 'string'
          ) {
            advertisedSessionRoutes.set(target.sessionId, {
              manifestUrl: composition.manifestUrl,
              rawAssetBaseUrl: composition.rawAssetBaseUrl,
            });
          }
          const candidate = descriptorOf(composition);
          if (!candidate) {
            selectedSessions.delete(target.sessionId);
            const summary = sessionsStore.state.byId[target.sessionId]?.summary;
            if (summary && summary.dormant !== true && summary.workspaceId) {
              plugins.unmount(target, { preserveInherited: true });
              inheritedOnlySessions.set(target.sessionId, target);
            } else {
              plugins.unmount(target);
            }
            const err = new Error('The session has an invalid Activity composition.');
            Object.assign(err, { diagnostic: { owner, reason: 'invalid-descriptor' } });
            throw err;
          }
          const sourceKey = JSON.stringify([
            target.workspaceId,
            candidate.id,
            candidate.revision,
            candidate.uiEntry ?? null,
            candidate.pluginEntries,
            candidate.plugins ?? null,
            candidate.localeCatalogs ?? null,
          ]);
          const genKey = updates.generationKey();
          const previous = selectedSessions.get(target.sessionId);
          if (previous && previous.generationKey === genKey && previous.sourceKey === sourceKey) {
            descriptor = previous.descriptor;
            sessionUncovered = previous.uncoveredPlugins;
          } else {
            selectedSessions.delete(target.sessionId);
            plugins.narrow(target, candidate.pluginEntries, candidate.plugins);
            onActivityLoad(owner, { loading: true });
            const outcome = await updates.selectSessionOutcome(candidate);
            if (!current()) return;
            if (outcome.status === 'no-generation') {
              if (!installed && checking !== undefined) {
                waitingForCatalog.add(owner);
                onActivityLoad(owner, { loading: true });
              } else {
                waitingForCatalog.delete(owner);
                onActivityLoad(owner, { loading: false });
              }
              return;
            }
            if (outcome.status === 'uncovered') {
              waitingForCatalog.delete(owner);
              plugins.unmount(target, { preserveInherited: true });
              inheritedOnlySessions.set(target.sessionId, target);
              failedOwners.set(owner, { target, attemptedRouteGen });
              const err = new Error('The installed Activity bundle does not cover this session.');
              reportMountFailure(err, {
                owner,
                id: candidate.id,
                revision: candidate.revision,
                reason: 'uncovered-paths',
              });
              onActivityLoad(owner, { loading: false, error: err.message });
              scheduleRetryIfRouteAdvanced(owner, target, attemptedRouteGen);
              return;
            }
            waitingForCatalog.delete(owner);
            inheritedOnlySessions.delete(target.sessionId);
            descriptor = outcome.descriptor;
            sessionUncovered = outcome.uncoveredPlugins ?? [];
            selectedSessions.set(target.sessionId, {
              generationKey: genKey,
              sourceKey,
              descriptor,
              uncoveredPlugins: sessionUncovered,
            });
            if (
              sessionUncovered.length > 0 &&
              (candidate.id !== outcome.descriptor.id || candidate.revision !== outcome.descriptor.revision)
            ) {
              const pubKey = `${candidate.id}:${String(candidate.revision)}`;
              if (!requestedCoverageFor.has(pubKey)) {
                requestedCoverageFor.add(pubKey);
                void loadCompositions('changed');
              }
            }
          }
        }
      } else {
        descriptor = descriptorOf(composition);
      }
      if (!descriptor) {
        plugins.unmount(target);
        if (epoch > 1) {
          home.clear();
          attentionHome.clear();
        }
        failedOwners.delete(owner);
        onActivityLoad(owner, { loading: false });
        if (target.scope === 'host') onActivityLoad('host-partial', { loading: false });
        else if (target.scope === 'workspace')
          onActivityLoad(`workspace-partial:${target.workspaceId}`, { loading: false });
        return;
      }
      if (target.scope !== 'session') compositions.set(descriptor.id, composition as SessionNativeComposition);
      // An unchanged composition must not replace usable cards with a spinner.
      if (target.scope === 'session' && sessionsStore.state.byId[target.sessionId]?.summary.dormant) {
        descriptor = { ...descriptor, sidebarOnly: true };
      }
      if (!plugins.mounted(target, descriptor)) {
        if (target.scope !== 'session') {
          home.clear();
          attentionHome.clear();
        }
        onActivityLoad(owner, { loading: true });
      }
      const mountResult = await plugins.mount(target, descriptor);
      if (!current()) return;
      if (target.scope === 'session' && sessionUncovered.length > 0) {
        failedOwners.set(owner, { target, attemptedRouteGen });
        onActivityLoad(owner, {
          loading: false,
          error: 'The installed Activity bundle does not cover this session.',
        });
        scheduleRetryIfRouteAdvanced(owner, target, attemptedRouteGen);
        return;
      }
      if (mountResult && !mountResult.complete) {
        const firstError = mountResult.errors[0];
        const message =
          firstError instanceof Error
            ? firstError.message
            : t('native.live.activityFailed', 'Activity failed to load.');
        failedOwners.set(owner, { target, attemptedRouteGen });
        reportMountFailure(firstError ?? new Error(message), {
          owner,
          id: descriptor.id,
          revision: descriptor.revision,
          reason: 'partial-mount',
        });
        if (target.scope === 'host') {
          onActivityLoad('host', { loading: false });
          onActivityLoad('host-partial', { loading: false, error: message });
        } else if (target.scope === 'workspace') {
          onActivityLoad(owner, { loading: false });
          onActivityLoad(`workspace-partial:${target.workspaceId}`, { loading: false, error: message });
        } else {
          onActivityLoad(owner, { loading: false, error: message });
        }
        scheduleRetryIfRouteAdvanced(owner, target, attemptedRouteGen);
        return;
      }
      failedOwners.delete(owner);
      onActivityLoad(owner, { loading: false });
      if (target.scope === 'host') onActivityLoad('host-partial', { loading: false });
      else if (target.scope === 'workspace')
        onActivityLoad(`workspace-partial:${target.workspaceId}`, { loading: false });
    } catch (error) {
      if (!current()) return;
      failedOwners.set(owner, { target, attemptedRouteGen });
      onActivityLoad(owner, {
        loading: false,
        error: error instanceof Error ? error.message : t('native.live.activityFailed', 'Activity failed to load.'),
      });
      reportMountFailure(error, { owner });
      scheduleRetryIfRouteAdvanced(owner, target, attemptedRouteGen);
    }
  };

  let runtime: SessionRuntime | undefined;
  const attachRuntime = () => {
    if (closed) return;
    runtime = startSessionRuntime(
      connection!.client,
      applyPresentationFrame,
      host.id,
      applyToolFrame,
      canConnect,
      (error) => {
        if (reconnectCeiling === undefined) return;
        const message = error instanceof Error ? error.message : String(error);
        if (/\b(?:401|403)\b|unauthori[sz]ed|forbidden|paired sealed protocol channel/iu.test(message))
          replaceConnection();
      },
      {
        windows: savedWindows,
        owns: (id) =>
          admitted(id) &&
          (id === focused || children.has(id)) &&
          sessionsStore.state.byId[id]?.summary.dormant === true,
      },
      lifecycle.onChange,
    );
    if (focused !== null) applyFocus();
  };
  if (connection) attachRuntime();
  else
    void connectionReady
      .then(() => {
        attachRuntime();
        reconcileChildren();
        if (catalogWaitingForSignIn) void loadCompositions();
      })
      .catch(reportMountFailure);

  const applyCatalog = async (
    catalog: NativeBundleCatalog,
    catalogOptions?: { remounting?: boolean; guard?: () => boolean; onHostMounted?: () => void },
  ) => {
    const guard = catalogOptions?.guard ?? beginCatalogOp();
    if (!guard()) return;
    await mount({ scope: 'host' }, catalog.nativeHost, { remounting: catalogOptions?.remounting, guard });
    catalogOptions?.onHostMounted?.();
    if (!guard()) return;
    const present = new Set(
      catalog.workspaces.map((w) => (host.id === undefined ? w.id : qualifyHostId(host.id, w.id))),
    );
    for (const workspaceId of Array.from(mountedWorkspaces)) {
      if (present.has(workspaceId)) continue;
      unmountWorkspaceSafe(workspaceId);
    }
    for (const workspace of catalog.workspaces) {
      if (!guard()) return;
      const workspaceId = host.id === undefined ? workspace.id : qualifyHostId(host.id, workspace.id);
      mountedWorkspaces.add(workspaceId);
      await mount({ scope: 'workspace', workspaceId }, workspace.nativeComposition, {
        remounting: catalogOptions?.remounting,
        guard,
      });
    }
  };
  const remountWithCatalog = async (catalog: NativeBundleCatalog, { guard }: { guard: () => boolean }) => {
    if (!guard()) return;
    remountingCount += 1;
    for (const owner of loadEpochs.keys()) loadEpochs.set(owner, (loadEpochs.get(owner) ?? 0) + 1);
    plugins.fenceAll(true);
    const retainedLive: string[] = [];
    for (const id of eligibleSessions) {
      const summary = sessionsStore.state.byId[id]?.summary;
      if (summary && summary.dormant !== true) {
        retainedLive.push(id);
        suppressedWatchIds.add(id);
      }
    }
    if (ready && retainedLive.length > 0) {
      const reduced = new Set(subscribed);
      for (const id of retainedLive) reduced.delete(id);
      subscribed = reduced;
      connection!.hub.watchSessions(reduced);
    }
    try {
      // Guarded per-owner dormant cleanup for mounted/inherited-only dormant sessions.
      for (const [id, target] of [...sessionMounts.entries(), ...inheritedOnlySessions.entries()]) {
        const summary = sessionsStore.state.byId[id]?.summary;
        if (summary?.dormant !== true) continue;
        try {
          plugins.unmount(target);
        } catch (error) {
          reportMountFailure(error, { owner: `session:${id}` });
        } finally {
          sessionMounts.delete(id);
          inheritedOnlySessions.delete(id);
          selectedSessions.delete(id);
          advertisedSessionRoutes.delete(id);
          waitingForCatalog.delete(`session:${id}`);
          failedOwners.delete(`session:${id}`);
          clearActivityLoad(`session:${id}`);
        }
      }
      const activeUiRev = plugins.activeUiRevision();
      const nextHostUiRevision = catalog.nativeHost?.uiEntry ? catalog.nativeHost.revision : undefined;
      const needsUiStop =
        (nextHostUiRevision !== undefined && activeUiRev !== undefined && nextHostUiRevision < activeUiRev) ||
        (catalog.nativeHost?.uiEntry === undefined && activeUiRev !== undefined);
      if (needsUiStop) {
        try {
          plugins.stop(false);
        } catch (error) {
          reportMountFailure(error, { owner: 'host' });
        }
        sessionMounts.clear();
        inheritedOnlySessions.clear();
        mountedWorkspaces.clear();
      }
      selectedSessions.clear();
      advertisedSessionRoutes.clear();
      failedOwners.clear();
      retiredRouteRefreshes.clear();
      requestedCoverageFor.clear();
      installedHostUiEntry = catalog.nativeHost?.uiEntry;
      await applyCatalog(catalog, { remounting: true, guard });
      if (!guard()) return;
      await syncPartialCatalogState();
      if (!guard()) return;
      // Reconcile latest focus & eligible live sessions before restoring watches.
      const reconciled = new Set<string>();
      for (;;) {
        const todo = [...new Set([...(focused !== null ? [focused] : []), ...eligibleSessions])].filter((id) => {
          if (reconciled.has(id)) return false;
          const summary = sessionsStore.state.byId[id]?.summary;
          return summary !== undefined && (summary.dormant !== true || id === focused);
        });
        if (todo.length === 0) break;
        for (const id of todo) {
          reconciled.add(id);
          await reconcileSessionMount(id, { remounting: true, guard });
          if (!guard()) return;
        }
      }
    } finally {
      remountingCount -= 1;
      if (remountingCount === 0) {
        suppressedWatchIds.clear();
        syncSubscription();
      }
    }
  };
  /** Reloads the computer's plugins from the selected version, after an install or a swap. */
  const remount = async () => {
    const guard = beginCatalogOp();
    const catalog = await updates.catalog();
    if (catalog && guard()) {
      await remountWithCatalog(catalog, { guard });
    }
  };
  const publishVersions = () =>
    void updates
      .versions()
      .then((versions) => {
        if (!closed) kept.versions.setState(() => versions);
      })
      .catch((error: unknown) => {
        if (!closed) reportMountFailure(error);
      });
  const settleWaitingForCatalog = () => {
    for (const owner of Array.from(waitingForCatalog)) {
      waitingForCatalog.delete(owner);
      onActivityLoad(owner, { loading: false });
    }
  };
  const syncPartialCatalogState = async () => {
    const partialCatalog = await updates.incomplete();
    if (closed) return false;
    if (partialCatalog) {
      onActivityLoad('catalog-partial', {
        loading: false,
        error: t('native.live.activityFailed', 'Activity failed to load.'),
      });
    } else {
      onActivityLoad('catalog-partial', { loading: false });
    }
    return partialCatalog;
  };
  let installedHostUiEntry: string | undefined;
  const hostMountedDeferred = Deferred.makeUnsafe<void>();
  const hostMounted = () => {
    Deferred.doneUnsafe(hostMountedDeferred, Exit.void);
  };
  const cached = Effect.runPromise(Deferred.await(hostMountedDeferred));
  const startup = updates
    .startup()
    .then(async (catalog) => {
      publishVersions();
      if (catalog && !closed) {
        const guard = beginCatalogOp();
        installed = true;
        installedHostUiEntry = catalog.nativeHost?.uiEntry;
        onActivityLoad('catalog', { loading: false });
        await syncPartialCatalogState();
        if (!guard()) return;
        await applyCatalog(catalog, { guard, onHostMounted: hostMounted });
        if (guard()) applyFocus();
      }
    })
    .catch((error: unknown) => {
      if (!closed) reportMountFailure(error);
    })
    .finally(hostMounted);
  let lastCheckReplacedCatalog = false;
  const checkCompositions = async (reoffer: boolean) => {
    const current = () => !closed;
    lastCheckReplacedCatalog = false;
    try {
      await startup;
      if (!current()) return;
      if (!installed) onActivityLoad('catalog', { loading: true });
      const response = await readBundleJson(COMPOSITIONS_ROUTE);
      if (!current()) return;
      if (!response.ok || !isRecord(response.json))
        throw new Error(t('native.live.extensionsUnavailable', 'Activity extensions are unavailable.'));
      const body = response.json;
      options.observeCompositions?.(body, request);
      const routeGenBefore = updates.routeGeneration();
      const result = await updates.check(body, { signal: bundleLifetime.signal, reoffer });
      publishVersions();
      if (!current()) return;
      const routeGenAfter = updates.routeGeneration();
      if (result.unavailable) {
        if (!installed)
          onActivityLoad('catalog', {
            loading: false,
            error: t('native.live.extensionsNotReady', 'Activity extensions are not ready yet.'),
          });
        else onActivityLoad('catalog', { loading: false });
        settleWaitingForCatalog();
        return;
      }
      if (result.catalog) {
        lastCheckReplacedCatalog = true;
        const guard = beginCatalogOp();
        const uiNewlyInstalled =
          installed && installedHostUiEntry === undefined && result.catalog.nativeHost?.uiEntry !== undefined;
        installed = true;
        setNativeTemplateChoice(body.nativeTemplate, host.id);
        if (uiNewlyInstalled) {
          await remountWithCatalog(result.catalog, { guard });
        } else {
          installedHostUiEntry = result.catalog.nativeHost?.uiEntry;
          await applyCatalog(result.catalog, { guard });
          if (guard()) applyFocus();
        }
      } else if (routeGenAfter > routeGenBefore) {
        for (const [owner, entry] of Array.from(failedOwners.entries())) {
          if (entry.attemptedRouteGen < routeGenAfter) {
            scheduleRetryIfRouteAdvanced(owner, entry.target, entry.attemptedRouteGen);
          }
        }
      }
      if (installed && current()) {
        const partialCatalog = await syncPartialCatalogState();
        if (partialCatalog && result.madeProgress === true && !closed) {
          trailing = trailing ?? 'changed';
        }
      }
      if (result.update) {
        if (!installed) settleWaitingForCatalog();
        const run = async (install: () => Promise<void>, now: boolean) => {
          try {
            if (closed) return;
            await install();
            publishVersions();
            if (closed) return;
            if (now) await remount();
          } catch (error) {
            if (current() && !installed)
              onActivityLoad('catalog', {
                loading: false,
                error:
                  error instanceof Error ? error.message : t('native.live.updateFailed', 'Activity update failed.'),
              });
            reportMountFailure(error);
            throw error instanceof Error ? error : new Error(String(error));
          }
        };
        const choice: NativeBundleUpdateChoice = {
          installNow: () => run(result.update!.installNow, true),
          installOnNextStart: () => run(result.update!.installOnNextStart, false),
          installLater: () => run(result.update!.installLater, false),
        };
        if (options.onBundleUpdate) options.onBundleUpdate(choice);
        else
          onActivityLoad('bundle-update', {
            loading: false,
            error: t(
              'native.live.updateAvailable',
              'An activity update is available. Reconnect to choose when to install it.',
            ),
          });
      }
      if (current()) onActivityLoad('catalog', { loading: false });
    } catch (error) {
      if (!current()) return;
      if (!installed)
        onActivityLoad('catalog', {
          loading: false,
          error: error instanceof Error ? error.message : t('native.live.activityFailed', 'Activity failed to load.'),
        });
      settleWaitingForCatalog();
      const diagnostic = isRecord(error) && isRecord(error.diagnostic) ? error.diagnostic : undefined;
      reportMountFailure(error, { ...diagnostic, owner: 'catalog' });
    } finally {
      if (!installed) settleWaitingForCatalog();
    }
  };
  let checking: Promise<void> | undefined;
  let trailing: 'changed' | 'retry' | undefined;
  const loadCompositions = (reason?: 'changed' | 'retry'): Promise<void> | undefined => {
    if (closed || bundleLifetime.signal.aborted || connection?.client.updateRequired || kept.link?.request !== request)
      return;
    if (checking) {
      if (reason === 'retry' || (reason === 'changed' && !trailing)) trailing = reason;
      return checking;
    }
    // A foreground or manual check already waiting for sign-in owns the recovery too.
    catalogWaitingForSignIn = false;
    checking = checkCompositions(reason === 'retry').finally(() => {
      checking = undefined;
      const next = trailing;
      trailing = undefined;
      // Authentication can finish while the timed-out check is still settling.
      if (next || (catalogWaitingForSignIn && connection)) void loadCompositions(next);
    });
    return checking;
  };
  const stopForeground = lifecycle.onChange((active) => {
    if (!active) flushTails();
    else if (replaceOnReturn) replaceConnection();
    else void loadCompositions();
  });
  void loadCompositions();

  /** A stopped session has no runtime to attach to: its history is read from disk, as the cockpit does. */
  let dormant: { sessionId: string; dispose: () => void } | undefined;

  const readDormantPage = async (
    sessionId: string,
    pageRequest: TranscriptPageRequest,
    signal?: AbortSignal,
  ): Promise<TranscriptPage> => {
    const response = await request({
      method: 'GET',
      target: `${hostPath(sessionId, '/transcript')}${transcriptPageQuery(pageRequest)}`,
      signal,
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      throw new Error(
        isRecord(body) && typeof body.error === 'string'
          ? body.error
          : t('native.live.historyUnavailable', 'The saved history is unavailable.'),
      );
    }
    if (!isRecord(body) || !Array.isArray(body.entries)) throw new Error('The saved history response was invalid.');
    return body as unknown as TranscriptPage;
  };

  const readDormantGroupedPage = async (
    sessionId: string,
    pageRequest: GroupedTranscriptPageRequest,
    signal?: AbortSignal,
  ): Promise<GroupedTranscriptPage | TranscriptPage> => {
    const response = await request({
      method: 'GET',
      target: `${hostPath(sessionId, '/transcript')}${transcriptPageQuery({ ...pageRequest, format: 'grouped-v1' })}`,
      signal,
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      throw new Error(
        isRecord(body) && typeof body.error === 'string'
          ? body.error
          : t('native.live.historyUnavailable', 'The saved history is unavailable.'),
      );
    }
    if (isRecord(body) && Array.isArray(body.items)) return body as unknown as GroupedTranscriptPage;
    if (isRecord(body) && Array.isArray(body.entries)) return body as unknown as TranscriptPage;
    throw new Error('The saved history response was invalid.');
  };

  const readDormantItemsPage = async (
    sessionId: string,
    pageRequest: TranscriptItemsRequest,
    signal?: AbortSignal,
  ): Promise<TranscriptItemsPage | GroupedTranscriptPage | TranscriptPage> => {
    const response = await request({
      method: 'GET',
      target: `${hostPath(sessionId, '/transcript')}${transcriptPageQuery({ ...pageRequest, format: 'items-v1' })}`,
      signal,
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const message =
        isRecord(body) && typeof body.error === 'string'
          ? body.error
          : t('native.live.historyUnavailable', 'The saved history is unavailable.');
      // A host that predates item pages refuses the format; the paged reader then falls back to grouped pages.
      if (response.status === 400 && /transcript format|format=items-v1/iu.test(message))
        throw new PoProtocolError({ code: 'unsupported', message });
      throw new Error(message);
    }
    if (isRecord(body) && Array.isArray(body.items))
      return body as unknown as TranscriptItemsPage | GroupedTranscriptPage;
    if (isRecord(body) && Array.isArray(body.entries)) return body as unknown as TranscriptPage;
    throw new Error('The saved history response was invalid.');
  };

  const readDormantActivityRun = async (
    sessionId: string,
    runRequest: ActivityRunRequest,
    signal?: AbortSignal,
  ): Promise<ActivityRunPage> => {
    const params = new URLSearchParams({ format: 'activity-run-v1', cursor: runRequest.groupCursor });
    if (runRequest.direction !== undefined) params.set('direction', runRequest.direction);
    if (runRequest.limit !== undefined) params.set('limit', String(runRequest.limit));
    const response = await request({
      method: 'GET',
      target: `${hostPath(sessionId, '/transcript')}?${params.toString()}`,
      signal,
    });
    const body: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const message =
        isRecord(body) && typeof body.error === 'string'
          ? body.error
          : t('native.live.historyUnavailable', 'The saved history is unavailable.');
      // A host without the activity-run route keeps the unsupported answer, so the activity sheet offers a retry.
      if (response.status === 404 || (response.status === 400 && /transcript format/iu.test(message)))
        throw new PoProtocolError({
          code: 'unsupported',
          message: t('native.live.activityRunUnavailable', 'Saved sessions cannot load the rest of this activity yet.'),
        });
      throw new Error(message);
    }
    if (isRecord(body) && Array.isArray(body.records)) return body as unknown as ActivityRunPage;
    throw new Error('The saved history response was invalid.');
  };

  const disposeDormant = () => {
    clearSidebar();
    dormant?.dispose();
    dormant = undefined;
  };

  let sidebar: { key: string; controller: AbortController } | undefined;
  const clearSidebar = () => {
    sidebar?.controller.abort();
    sidebar = undefined;
  };
  const reconcileSessionMount = async (
    sessionId: string,
    reconcileOptions?: { remounting?: boolean; guard?: () => boolean; refresh?: boolean },
  ) => {
    const summary = sessionsStore.state.byId[sessionId]?.summary;
    const workspaceId = summary?.workspaceId ?? null;
    if (workspaceId !== null) {
      (registry?.bindSessionWebWorkspace ?? bindSessionWebWorkspace)(sessionId, workspaceId);
      boundSessions.add(sessionId);
    }
    if (summary?.dormant === true) {
      if (sessionId !== focused || !workspaceId || !admitted(sessionId)) return;
      const key = JSON.stringify([
        sessionId,
        workspaceId,
        'preset' in summary && summary.preset,
        'selection' in summary && summary.selection,
      ]);
      if (sidebar?.key === key && !reconcileOptions?.remounting && !reconcileOptions?.refresh) return;
      clearSidebar();
      const controller = new AbortController();
      sidebar = { key, controller };
      const { signal } = controller;
      const current = () =>
        !signal.aborted &&
        admitted(sessionId) &&
        focused === sessionId &&
        sessionsStore.state.byId[sessionId]?.summary.dormant === true &&
        (reconcileOptions?.guard?.() ?? true);
      const owner = `session:${sessionId}`;
      onActivityLoad(owner, { loading: true });
      try {
        // Retire any live hooks before waiting for the saved layout, even on older hosts.
        const previous = sessionMounts.get(sessionId);
        if (previous && !reconcileOptions?.refresh) {
          sessionMounts.delete(sessionId);
          selectedSessions.delete(sessionId);
          plugins.unmount(previous, { preserveInherited: true });
          inheritedOnlySessions.set(sessionId, previous);
        }
        const response = await request({
          method: 'GET',
          target: hostPath(sessionId, '/sidebar') + '?client=native',
          signal,
        });
        if (!current()) return;
        const body: unknown = response.ok ? await response.json() : undefined;
        if (!current()) return;
        if (!isRecord(body) || !body.nativeComposition) {
          if (response.status === 404) return clearActivityLoad(owner);
          throw new Error(t('native.live.extensionsUnavailable', 'Activity extensions are unavailable.'));
        }
        const target: WebPluginMount = { scope: 'session', sessionId, workspaceId };
        inheritedOnlySessions.delete(sessionId);
        sessionMounts.set(sessionId, target);
        await mount(target, body.nativeComposition, { ...reconcileOptions, guard: current });
      } catch (error) {
        if (!current()) return;
        reportMountFailure(error, { owner });
        onActivityLoad(owner, { loading: false, error: t('native.live.activityFailed', 'Activity failed to load.') });
      }
      return;
    }
    if (summary?.nativeComposition && workspaceId !== null) {
      const wasInheritedOnly = inheritedOnlySessions.has(sessionId);
      const target: WebPluginMount = { scope: 'session', sessionId, workspaceId };
      sessionMounts.set(sessionId, target);
      await mount(target, summary.nativeComposition, reconcileOptions);
      if (wasInheritedOnly && !closed && (!reconcileOptions?.guard || reconcileOptions.guard())) {
        refreshSessionChannels([sessionId]);
      }
      return;
    }
    if (workspaceId !== null && sessionMounts.has(sessionId)) {
      const target = sessionMounts.get(sessionId)!;
      sessionMounts.delete(sessionId);
      selectedSessions.delete(sessionId);
      advertisedSessionRoutes.delete(sessionId);
      waitingForCatalog.delete(`session:${sessionId}`);
      failedOwners.delete(`session:${sessionId}`);
      try {
        plugins.unmount(target, { preserveInherited: true });
      } catch (error) {
        reportMountFailure(error, { owner: `session:${sessionId}` });
      }
      inheritedOnlySessions.set(sessionId, target);
      clearActivityLoad(`session:${sessionId}`);
    }
  };

  /** Attaches a live session, or reads a stopped one's history; re-run when either side of that changes. */
  const applyFocus = () => {
    const sessionId = focused;
    const summary = sessionId === null ? undefined : sessionsStore.state.byId[sessionId]?.summary;
    const workspaceId = summary?.workspaceId ?? null;
    if (sessionId !== null && workspaceId !== null) {
      (registry?.bindSessionWebWorkspace ?? bindSessionWebWorkspace)(sessionId, workspaceId);
      boundSessions.add(sessionId);
    }
    if (registry) {
      registry.activateWebPluginWorkspace(workspaceId);
      registry.activateWebPluginSession(sessionId);
    } else {
      activateWebPluginWorkspace(workspaceId);
      activateWebPluginSession(sessionId);
    }
    const isDormant = summary?.dormant === true;
    if (dormant && (dormant.sessionId !== sessionId || !isDormant)) disposeDormant();
    if (sessionId !== null && remountingCount === 0) {
      void reconcileSessionMount(sessionId);
    }
    if (!isDormant || sessionId === null) {
      runtime?.focus(sessionId);
      return;
    }
    runtime?.focus(null);
    if (dormant) return;
    dormant = { sessionId, dispose: watchHistory(sessionId) };
  };
  function watchHistory(sessionId: string) {
    let held = savedReaders.get(sessionId);
    if (!held) {
      let controller: AbortController | undefined;
      const resume = () => {
        if (controller || historyOffline) return;
        controller = new AbortController();
        const { signal } = controller;
        const reader: Parameters<typeof createPagedTranscript>[1] = {
          readTranscriptPage: (request) => readDormantPage(sessionId, request, signal),
          readGroupedTranscriptPage: (request) => readDormantGroupedPage(sessionId, request, signal),
          readTranscriptItems: (request) => readDormantItemsPage(sessionId, request, signal),
          readActivityRun: (request) => readDormantActivityRun(sessionId, request, signal),
        };
        const existing = savedWindows.get(sessionId);
        existing?.attachReader(reader, { preserveDetached: true, context: BACKGROUND_CONTEXT });
        const transcript =
          existing ??
          createPagedTranscript(
            sessionId,
            reader,
            applyPresentationFrame,
            BACKGROUND_CONTEXT,
            undefined,
            (id, frame, replay) => {
              if (id === focused) applyToolFrame(id, frame, replay);
            },
            { byteBudget: NATIVE_TRANSCRIPT_BYTE_BUDGET },
          );
        savedWindows.set(sessionId, transcript);
        void transcript.initialize().catch((error: unknown) => {
          if (signal.aborted) return;
          applyPresentationFrame(
            sessionId,
            { type: 'error', message: error instanceof Error ? error.message : String(error) },
            false,
          );
        });
      };
      const pause = () => {
        savedWindows.get(sessionId)?.detachReader();
        controller?.abort();
        controller = undefined;
      };
      held = { pause, resume, refs: 0 };
      savedReaders.set(sessionId, held);
      resume();
    }
    held.refs++;
    return () => {
      if (--held.refs > 0) return;
      savedReaders.delete(sessionId);
      held.pause();
      if (!admitted(sessionId) || (focused !== sessionId && !children.has(sessionId))) {
        savedWindows.get(sessionId)?.dispose();
        savedWindows.delete(sessionId);
      }
    };
  }

  const children = new Map<string, { count: number; mode?: 'live' | 'history'; release?: () => void }>();
  function reconcileChildren() {
    for (const [id, watch] of children) {
      const mode =
        admitted(id) && id !== focused && runtime
          ? sessionsStore.state.byId[id]?.summary.dormant
            ? 'history'
            : 'live'
          : undefined;
      if (mode === watch.mode) continue;
      watch.mode = mode;
      watch.release?.();
      watch.release = undefined;
      if (mode === 'live') watch.release = runtime?.watchChildSessionTranscript(id);
      if (mode === 'history') watch.release = watchHistory(id);
    }
  }
  const pruneSessionMounts = () => {
    const keepSession = (id: string) =>
      id === focused ||
      heldVoiceSessions.state.has(id) ||
      transientTabsStore.state[id]?.some((tab) => tab.targetSessionId !== undefined && tab.targetSessionId !== id);
    for (const [id, target] of Array.from(sessionMounts.entries())) {
      if (keepSession(id)) continue;
      try {
        plugins.unmount(target);
      } catch (error) {
        reportMountFailure(error, { owner: `session:${id}` });
      } finally {
        sessionMounts.delete(id);
        inheritedOnlySessions.delete(id);
        advertisedSessionRoutes.delete(id);
        boundSessions.delete(id);
        eligibleSessions.delete(id);
        waitingForCatalog.delete(`session:${id}`);
        failedOwners.delete(`session:${id}`);
        clearActivityLoad(`session:${id}`);
      }
    }
    for (const [id, target] of Array.from(inheritedOnlySessions.entries())) {
      if (keepSession(id)) continue;
      try {
        plugins.unmount(target);
      } catch (error) {
        reportMountFailure(error, { owner: `session:${id}` });
      } finally {
        inheritedOnlySessions.delete(id);
        boundSessions.delete(id);
        eligibleSessions.delete(id);
        clearActivityLoad(`session:${id}`);
      }
    }
    for (const id of Array.from(boundSessions)) {
      if (keepSession(id) || sessionMounts.has(id) || inheritedOnlySessions.has(id)) continue;
      boundSessions.delete(id);
      eligibleSessions.delete(id);
      (registry?.removeSessionWebPlugins ?? removeSessionWebPlugins)(id);
    }
    for (const id of Array.from(eligibleSessions)) {
      if (!keepSession(id)) eligibleSessions.delete(id);
    }
  };

  const openSession = (sessionId: string | null) => {
    if (closed || sessionId === focused) return;
    const previous = focused;
    focused = sessionId !== null && owned(sessionId) ? sessionId : null;
    if (focused !== null) eligibleSessions.add(focused);
    pruneSessionMounts();
    if (focused !== null) {
      setActiveSession(focused);
      activateWebPluginWorkspace(sessionsStore.state.byId[focused]?.summary.workspaceId ?? null);
      activateWebPluginSession(focused);
    } else if (host.id === undefined || sessionsStore.state.activeId === previous) {
      setActiveSession(null);
    }
    applyFocus();
    reconcileChildren();
    syncSubscription();
  };

  const stopVoiceSessions = heldVoiceSessions.subscribe(pruneSessionMounts);
  const stopTransientTabs = transientTabsStore.subscribe(pruneSessionMounts);
  let channelEpoch = sessionsStore.state.hostAuthOwnerEpochs?.[host.id ?? 'default'];
  const stopAdmission = sessionsStore.subscribe?.(() => {
    const epoch = sessionsStore.state.hostAuthOwnerEpochs?.[host.id ?? 'default'];
    if (epoch !== channelEpoch) {
      snapshots.clear();
      home.clear();
      attentionHome.clear();
      channelEpoch = epoch;
    }

    for (const id of snapshots.keys()) if (!admitted(id)) snapshots.delete(id);
    reconcileChildren();
  });
  const stopHeldChannels = heldSessionChannels.subscribe(() => syncSubscription());
  const stopHeldChannelTypes = heldSessionChannelTypes?.subscribe(() => syncSubscription());
  if (liveHosts++ === 0) stopFileLinkModes = bindSessionFileLinkModes();

  const changeVersion = async (change: () => Promise<void>) => {
    try {
      await change();
      await remount();
    } catch (error) {
      reportMountFailure(error);
      throw error instanceof Error ? error : new Error(String(error));
    } finally {
      publishVersions();
    }
  };

  return {
    cached,
    home,
    attentionHome,
    get hasVoiceSession() {
      return hasVoiceSession();
    },
    open: openSession,
    holdSessionChannels(id, receive) {
      if (!admitted(id)) return () => {};
      const previous = Array.from(snapshots.get(id)?.values() ?? []);
      const release = holdSessionChannels(id, receive);
      if (receive)
        try {
          for (const { frame } of previous) {
            if (typeof frame.type === 'string' && channelRegistry.isEphemeralChannel(id, frame.type)) {
              snapshots.get(id)?.delete(frame.type);
              continue;
            }
            receive(frame);
          }
        } catch (error) {
          release();
          throw error;
        }
      return release;
    },
    watchChildSessionTranscript(id) {
      if (!admitted(id)) return () => {};
      const watch = children.get(id) ?? { count: 0 };
      children.set(id, watch);
      watch.count++;
      reconcileChildren();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (--watch.count === 0) {
          children.delete(id);
          watch.release?.();
        }
      };
    },
    retryActivity(sessionId) {
      if (closed || sessionId !== focused) return;
      retriedForRouteGen.clear();
      selectedSessions.delete(sessionId);
      clearSidebar();
      const checkPromise = loadCompositions('retry');
      applyFocus();
      if (checkPromise) {
        void checkPromise.then(async () => {
          if (closed || !installed || lastCheckReplacedCatalog) return;
          const catalog = await updates.catalog();
          if (!catalog || closed) return;
          if (failedOwners.has('host')) await mount({ scope: 'host' }, catalog.nativeHost);
          for (const workspace of catalog.workspaces) {
            if (closed) return;
            const workspaceId = host.id === undefined ? workspace.id : qualifyHostId(host.id, workspace.id);
            if (failedOwners.has(`workspace:${workspaceId}`)) {
              await mount({ scope: 'workspace', workspaceId }, workspace.nativeComposition);
            }
          }
          if (!closed && focused === sessionId && failedOwners.has(`session:${sessionId}`)) {
            selectedSessions.delete(sessionId);
            applyFocus();
          }
        });
      }
    },
    bundle: {
      versions: kept.versions,
      installPending: () => changeVersion(updates.installPending),
      swapPrevious: () => changeVersion(updates.swapPrevious),
    },
    async wake(sessionId, options) {
      const generation = accountGeneration.state;
      const epoch = ownerEpoch();
      const initial = sessionsStore.state.byId[sessionId]?.summary;
      const target = hostPath(sessionId, '/revive');
      // A Cloud-linked computer has no Face ID key to confirm with; its sign-in is what admits the wake.
      const response =
        cloudComputer || options?.silent === true
          ? await request({ method: 'POST', target })
          : await fetchWithStepUp({ method: 'POST', target }, undefined, undefined, host.id);
      if (response.ok) return;
      const body: unknown = await response.json().catch(() => undefined);
      if (options?.silent && response.status === 401 && isRecord(body) && typeof body.action === 'string') return;
      // Another client may have revived the same dormant record before this request arrived.
      const current = sessionsStore.state.byId[sessionId];
      if (
        response.status === 404 &&
        !closed &&
        generation === accountGeneration.state &&
        epoch === ownerEpoch() &&
        owned(sessionId) &&
        initial?.id === sessionId &&
        initial.workspaceId &&
        owned(initial.workspaceId) &&
        current?.canInteract === true &&
        current.summary.id === sessionId &&
        current.summary.workspaceId === initial.workspaceId &&
        current.summary.dormant !== true
      )
        return;
      throw new Error(
        isRecord(body) && typeof body.error === 'string'
          ? body.error
          : t('native.live.wakeFailed', 'Po could not wake this session.'),
      );
    },
    async searchFiles(sessionId, query) {
      try {
        const response = await request({
          method: 'GET',
          target: `${hostPath(sessionId, '/plugins/files')}?q=${encodeURIComponent(query)}`,
        });
        if (!response.ok) return [];
        const body: unknown = await response.json();
        return isRecord(body) && Array.isArray(body.files)
          ? body.files.filter((file): file is string => typeof file === 'string')
          : [];
      } catch {
        return []; // Completion is a convenience; a failed lookup just shows nothing, as in the cockpit.
      }
    },
    close({ preserveHost = false } = {}) {
      if (closed) return;
      closed = true;
      flushTails();
      stopForeground();
      bundleLifetime.abort();
      clearAllActivityLoads();
      // A reconnect keeps the computer's plugins mounted for the next connection; anything else stops them.
      const keep = preserveHost && host.id !== undefined && keptPlugins.get(host.id) === kept;
      if (kept.link?.request === request) kept.link = undefined;
      clearFirstFeed();
      clearReconnectCeiling();
      for (const watch of children.values()) watch.release?.();
      children.clear();
      snapshots.clear();
      stopAdmission?.unsubscribe();
      stopHomeAccount?.unsubscribe();
      stopHeldChannels.unsubscribe();
      stopHeldChannelTypes?.unsubscribe();
      stopVoiceSessions.unsubscribe();
      stopTransientTabs.unsubscribe();
      completionTabs.dispose();
      if (--liveHosts === 0) {
        stopFileLinkModes?.();
        stopFileLinkModes = undefined;
      }
      home.close();
      attentionHome.close();
      disconnectHostCaptures();
      disposeDormant();
      for (const transcript of savedWindows.values()) transcript.dispose();
      savedWindows.clear();
      if (focused !== null && sessionsStore.state.activeId === focused) setActiveSession(null);
      if (registry) {
        registry.activateWebPluginSession(null);
        registry.activateWebPluginWorkspace(null);
      } else {
        activateWebPluginSession(null);
        activateWebPluginWorkspace(null);
      }
      if (!keep) {
        if (host.id !== undefined && keptPlugins.get(host.id) === kept) keptPlugins.delete(host.id);
        for (const id of Array.from(boundSessions)) {
          boundSessions.delete(id);
          if (!sessionMounts.has(id)) (registry?.removeSessionWebPlugins ?? removeSessionWebPlugins)(id);
        }
        sessionMounts.clear();
        selectedSessions.clear();
        inheritedOnlySessions.clear();
        advertisedSessionRoutes.clear();
        eligibleSessions.clear();
        stopHostPlugins(kept, reportMountFailure);
      }
      runtime?.stop();
      unbindLogs();
      unbindHttpRetired?.();
      unbindAsyncHttpRetired?.();
      connection?.close();
    },
  };
}
