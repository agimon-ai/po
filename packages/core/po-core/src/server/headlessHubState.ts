import { Effect } from 'effect';

import type {
  PoAppliedProfileIdentity,
  PoDirectEventBus,
  PoHubChannel,
  PoHubChannelHost,
  PoHubCreatorQuery,
  PoHubCreatorResolution,
  PoHubDormantSession,
  PoHubReservedWorktreeProvisioner,
  PoHubSessionApiRequest,
  PoHubSessionCreateRequest,
  PoHubSessionScope,
  PoHubSessionService,
  PoHubSessionMentions,
  PoSessionCommunicationEndpoint,
  PoSessionPeerProfile,
  PoSessionMention,
  PoHubSessionReservations,
  PoPendingSessionSetup,
  PoSessionActivity,
  PoSessionWorkflow,
  PoSessionIdentity,
  PoSessionVoicePresence,
  PoSessionMemberStatus,
} from '../exports/hubChannel';
import type { PoApiContext, PoApiMount, PoEditPresence } from '../exports/packageApi';
import { createPoPluginRegistry } from '../exports/pluginProtocol';
import {
  type LoadedServerPackage,
  type PoServerHost,
  type PoServerPackageFailure,
  PoServerScope,
} from '../exports/serverPlugin';
import type { PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import { parseHomeProjection } from '../schemas/home';
import type { PoPlatform } from '../schemas/platform';
import { runWithHostTelemetry } from '../services/hostTelemetry';
import { createPoSessionLifecycle } from '../services/sessionLifecycle';
import type { PoSessionLifecycleAttempt } from '../services/sessionLifecycle/type';
import type { HeadlessSessionCloseOptions } from '../systems/main/types/headlessSessionManager';
import type { DormantProfileCacheEntry } from './headlessHubDormantProfile';
import type {
  HeadlessHubEvent,
  HeadlessHubOptions,
  HeadlessHubSession,
  HeadlessWorkspace,
  NotificationDeliveryReceipt,
  SessionGitStatus,
} from './headlessHubTypes';

export interface StartedChannel {
  readonly channel: PoHubChannel;
  readonly source: ReturnType<PoHubChannel['start']>;
  readonly mount: PoApiMount;
  /** The package that registered it; its next generation may replace it in place. */
  readonly owner?: string;
}
export function createHeadlessHubData(options: HeadlessHubOptions) {
  // A broken channel must not prevent the remaining channels from seeing a deletion.
  const reportChannelCleanupFailure =
    options.onNotice ??
    ((message: string) => runWithHostTelemetry(options.platform.telemetry, Effect.logWarning(message)));
  const gitReads = new Set<{
    cwd: string;
    shell: ReturnType<PoPlatform['env']>;
    environment: HeadlessHubSession['environment'];
    promise: Promise<SessionGitStatus | undefined>;
  }>();
  const lifecycle = createPoSessionLifecycle({
    onError: (error) => options.onNotice?.(`Session lifecycle observer failed: ${String(error)}`),
  });
  const pendingCreates = new Map<string, Promise<HeadlessHubSession>>();
  const sessions = new Map<string, HeadlessHubSession>();
  const pendingSetups = new Map<string, readonly PoPendingSessionSetup[]>();
  const activities = new Map<string, PoSessionActivity>();
  const workflows = new Map<string, readonly PoSessionWorkflow[]>();
  const activitySources = new Map<string, string | undefined>();
  const voicePresences = new Map<string, PoSessionVoicePresence>();
  /** Kept for dormant sessions too, so a sleeping assistant still has its name and position. */
  const identities = new Map<string, PoSessionIdentity>();
  const summaries = new Map<string, string>();
  const statuses = new Map<string, PoSessionMemberStatus>();
  const pendingApprovals = new Map<string, number>();
  const pendingApprovalCounts = new Map<string, number>();
  const durableApprovalSessions = new Set<string>();
  const pendingAsks = new Map<string, Map<string, number>>();
  /**
   * Sessions the person named to a session with `@session:`, by the mentioning session. `active` lets the two message
   * until the mentioning session compacts; then they are `expired` until approved again. Saved in its metadata.
   */
  const mentions = new Map<string, { active: Set<string>; expired: Set<string> }>();
  // ponytail: in memory, so a server restart drops launch links until persisted beside the session record.
  /** A host package placed a session for its owner (`startedByOf`): the two may message, and nothing more. */
  const launchLinks = new Set<string>();
  const pluginRegistry = createPoPluginRegistry();
  const workspacePresence = new Map<string, PoEditPresence>();
  const channels = new Map<string, StartedChannel>();
  const listeners = new Set<(event: HeadlessHubEvent) => void>();
  const subscriptions = new Set<() => void>();
  const sessionCleanups = new Map<string, () => void>();
  const presentationCleanups = new Map<string, () => void>();
  const compositionRefreshers = new Map<string, () => void>();
  const profileRefreshers = new Map<string, (passEpoch: number, passCache: Map<string, unknown>) => Promise<void>>();
  const peerProfileRebinders = new Map<
    string,
    (identity: PoAppliedProfileIdentity | undefined, persistClear: boolean) => void
  >();
  const selectedProfileNames = new Map<string, string | undefined>();
  const appliedOwnerKeys = new Map<string, string | undefined>();
  /** Profile icons by session, kept out of summaries because each can be hundreds of kilobytes. */
  const avatarIcons = new Map<string, string>();
  const sessionShutdowns = new Map<
    string,
    {
      session: Pick<HeadlessHubSession, 'id' | 'workspaceId' | 'parentSessionId'>;
      join: () => Promise<void>;
      pending: boolean;
    }
  >();
  const directEventListeners = new Map<string, Set<(payload: unknown) => void>>();
  const directEventLatest = new Map<string, unknown>();
  const maxDirectEventLatest = 4096;
  const communicationEndpoints = new Map<
    string,
    {
      listeners: Map<string, Set<(sourceSessionId: string, payload: unknown) => void>>;
      readyListeners: Set<(peerSessionId: string) => void>;
      registrationListeners: Set<() => void>;
      ready: boolean;
      profile?: PoSessionPeerProfile;
      pendingExplicitClear: boolean;
      lastPersistedIdentity?: PoAppliedProfileIdentity;
      hasPersistedIdentity: boolean;
      endpoint: PoSessionCommunicationEndpoint;
    }
  >();
  const dormantProfiles = new Map<string, DormantProfileCacheEntry>();
  const dormantProfileInflight = new Map<string, { key: string; promise: Promise<void> }>();
  /** The mount table each served host or workspace scope publishes, by mount key. */
  const scopeHosts = new Map<string, { readonly host: PoServerHost; readonly scope: PoServerScope }>();
  // The IoC levels above sessions. Each outlives the packages installed into it, so a reload keeps
  // what its ancestors bound, and a session opens below the one it belongs to.
  const workspaceScopes = new Map<string, Promise<PoServerScope>>();
  const workspaces = new Map<string, HeadlessWorkspace>();
  const compositionRevisions = new Map<string, number>();
  const revisions = new Map<string, number>();
  // Counters start from the hub's start time, so a restarted host never repeats a value a client already holds.
  const revisionBase = Date.now();
  const pendingHomeTopics = new Set<string>();
  // ponytail: section subscriptions isolate rendering, but reads still fetch one HomeSnapshot. Add section-specific RPCs and readers if payload size becomes a measured problem.
  // Signatures stay local to a session, so authorization subsets cannot hide a change.
  const homeProjections = new Map<string, string>();
  const homeCandidates = new Map<string, Set<string>>();
  const homeProjectionCandidates = new Map<string, Set<string>>();
  const homeSourceGenerations = new WeakMap<object, number>();
  const homeSourceRevisions = new Map<string, { revision: number; cacheKey: string }>();
  const worktreeProvisioners = new Map<string, { mount: PoApiMount; provisioner: PoHubReservedWorktreeProvisioner }>();
  const MAX_NOTIFICATION_RECEIPTS = 512;
  const NOTIFICATION_RECEIPT_TTL_MS = 5 * 60_000;
  const notificationReceipts = new Map<string, number>();
  const notificationReceiptListeners = new Set<(receipt: NotificationDeliveryReceipt) => void>();
  const liveRecipientCheckers = new Set<(recipientId: string, sessionId: string) => boolean>();
  const sessionHolds = new Map<string, { count: number; viewers: number; departedAt?: number }>();
  const queuedEvents: HeadlessHubEvent[] = [];
  return {
    options,
    reportChannelCleanupFailure,
    gitReads,
    lifecycle,
    pendingCreates,
    sessions,
    pendingSetups,
    activities,
    workflows,
    activitySources,
    voicePresences,
    identities,
    summaries,
    statuses,
    pendingApprovals,
    pendingApprovalCounts,
    durableApprovalSessions,
    pendingAsks,
    mentions,
    launchLinks,
    pluginRegistry,
    workspacePresence,
    channels,
    channelConnections: new Map<string, import('./headlessHubTypes').HubConnectionBinding>(),
    listeners,
    subscriptions,
    sessionCleanups,
    presentationCleanups,
    compositionRefreshers,
    profileRefreshers,
    peerProfileRebinders,
    selectedProfileNames,
    appliedOwnerKeys,
    avatarIcons,
    dormantProfiles,
    dormantProfileInflight,
    sessionShutdowns,
    directEventListeners,
    directEventLatest,
    maxDirectEventLatest,
    communicationEndpoints,
    scopeHosts,
    workspaceScopes,
    workspaces,
    compositionRevisions,
    revisions,
    revisionBase,
    pendingHomeTopics,
    homeProjections,
    homeCandidates,
    homeProjectionCandidates,
    homeSourceGenerations,
    homeSourceRevisions,
    worktreeProvisioners,
    MAX_NOTIFICATION_RECEIPTS,
    NOTIFICATION_RECEIPT_TTL_MS,
    notificationReceipts,
    notificationReceiptListeners,
    liveRecipientCheckers,
    sessionHolds,
    queuedEvents,
  };
}

/** The shared constant and collection state of one headless hub. */
export type HeadlessHubData = ReturnType<typeof createHeadlessHubData>;

/** Locals the hub reassigns after its closures capture them, read and written through the state object. */
export interface HeadlessHubMutable {
  refreshEpoch: number;
  activeProfileRefresh: Promise<void> | undefined;
  profileRefreshPending: boolean;
  closed: boolean;
  closing: Promise<void> | undefined;
  globalScope: Promise<PoServerScope> | undefined;
  homeBumpQueued: boolean;
  sessionService: PoHubSessionService;
  publishing: boolean;
}

/** The hub's inner closures, shared between the files that build them. */
export interface HeadlessHubClosures {
  deliver: <T extends unknown[]>(targets: Iterable<(...args: T) => void>, ...args: T) => void;
  readGitStatus: (
    cwd: string,
    shell: ReturnType<PoPlatform['env']>,
    environment: HeadlessHubSession['environment'],
  ) => Promise<SessionGitStatus | undefined>;
  effectiveStatus: (id: string) => PoSessionMemberStatus | undefined;
  sessionPair: (one: string, two: string) => string;
  present: (session: HeadlessHubSession) => HeadlessHubSession;
  setSessionPendingApprovals: (
    sessionId: string,
    count: number,
    options?: { readonly durableDormancy?: boolean },
  ) => void;
  openGlobalScope: () => Promise<PoServerScope>;
  openWorkspaceScope: (workspaceId: string) => Promise<PoServerScope>;
  bumpRevision: (topic: string) => void;
  removeHomeProjection: (key: string) => void;
  readHomeProjection: (
    session: HeadlessHubSession,
    frameType: string,
    source: StartedChannel['source'],
  ) => Promise<ReturnType<typeof parseHomeProjection>>;
  readHomeProjectionSync: (
    session: HeadlessHubSession,
    frameType: string,
    source: StartedChannel['source'],
  ) => ReturnType<typeof parseHomeProjection>;
  indexHomeProjection: (
    key: string,
    frameType: string,
    session: HeadlessHubSession,
    projection: NonNullable<ReturnType<typeof parseHomeProjection>>,
  ) => void;
  queueHomeBump: (session: Pick<HeadlessHubSession, 'workspaceId'>) => void;
  receiptCacheKey: (recipientId: string, sessionId: string, eventKey: string) => string;
  pruneNotificationReceipts: (now: number) => void;
  emit: (event: HeadlessHubEvent) => void;
  sessionScopes: () => readonly PoHubSessionScope[];
  publish: (
    frameType: string,
    sessionId: string,
    payload: unknown,
    connectionId?: string,
    deviceId?: string,
    mediaRegistrationId?: string,
  ) => void;
  mountKey: (mount: PoApiMount) => string;
  belongs: (mount: PoApiMount, session: Pick<HeadlessHubSession, 'id' | 'workspaceId'>) => boolean;
  ownedBy: (mount: PoApiMount, sessionId: string) => boolean;
  canClose: (mount: PoApiMount, session: Pick<HeadlessHubSession, 'id' | 'workspaceId' | 'parentSessionId'>) => boolean;
  communicationRoute: (
    sourceId: string,
    targetId: string,
    saved?: readonly PoHubDormantSession[],
  ) =>
    | {
        input: Parameters<NonNullable<HeadlessHubOptions['communicationPolicy']>>[0];
        peer: HeadlessHubSession | PoHubDormantSession;
      }
    | undefined;
  canCommunicate: (sourceId: string, targetId: string) => boolean;
  registerReservedWorktreeProvisioner: (mount: PoApiMount, provisioner: PoHubReservedWorktreeProvisioner) => () => void;
  worktreeProvisionerFor: (parent: HeadlessHubSession) => PoHubReservedWorktreeProvisioner | undefined;
  reaches: (mount: PoApiMount, session: HeadlessHubSession) => boolean;
  selectedChannels: (session: HeadlessHubSession) => StartedChannel[];
  selectedChannel: (session: HeadlessHubSession, frameType: string) => StartedChannel | undefined;
  serves: (mount: PoApiMount, frameType: string, session: HeadlessHubSession) => boolean;
  directEventKey: (frameType: string, sessionId: string) => string;
  directEvents: PoDirectEventBus;
  announceCommunicationReady: (sessionId: string) => void;
  bindCommunication: (sessionId: string) => PoSessionCommunicationEndpoint;
  mentionsOf: (owner: string) => { active: Set<string>; expired: Set<string> };
  addMention: (list: Set<string>, id: string) => void;
  persistMentions: (owner: string) => void;
  mentionTarget: (id: string, dormant: readonly PoHubDormantSession[]) => PoSessionMention | undefined;
  mentionService: PoHubSessionMentions;
  hubAuthenticated: (request: PoHubSessionApiRequest) => PoHubSessionApiRequest;
  reservationsFor: (mount: PoApiMount) => PoHubSessionReservations | undefined;
  createInWorkspace: (
    request: PoHubSessionCreateRequest & { workspaceId: string },
  ) => ReturnType<NonNullable<HeadlessHubOptions['createSession']>>;
  resolveCreator: (query: PoHubCreatorQuery) => Promise<PoHubCreatorResolution | undefined>;
  channelHost: (frameType: string, mount: PoApiMount) => PoHubChannelHost;
  invalidateHomeSource: (session: HeadlessHubSession, frameType: string) => void;
  startChannel: (channel: PoHubChannel, mount: PoApiMount, owner?: string) => StartedChannel | undefined;
  releaseChannel: (channel: PoHubChannel, started: StartedChannel) => void;
  acquireChannelInterest: (sessionId: string, frameTypes?: readonly string[]) => () => void;
  syncSessionChannelInterest: (session: HeadlessHubSession) => void;
  clearSessionChannelInterest: (session: HeadlessHubSession) => void;
  receiveMountedChannel: (
    mount: PoApiMount,
    sessionId: string,
    frameType: string,
    payload: unknown,
    connectionId: string,
  ) => boolean;
  assertSessionCleanup: (sessionId: string, mount?: PoApiMount) => void;
  unregisterSession: (sessionId: string, closeOptions?: HeadlessSessionCloseOptions) => void;
  startSessionShutdown: (
    session: HeadlessHubSession,
    closeOptions?: HeadlessSessionCloseOptions,
    origin?: 'sweep',
  ) => Promise<void>;
  closeSession: (sessionId: string, closeOptions?: HeadlessSessionCloseOptions, origin?: 'sweep') => Promise<void>;
  promptTarget: (sessionId: string, parentSessionId: string | undefined) => HeadlessHubSession;
  register: (
    session: HeadlessHubSession,
    attempt: PoSessionLifecycleAttempt,
    publishCompositions?: () => Pick<HeadlessHubSession, 'webComposition' | 'nativeComposition'>,
  ) => void;
  installOptions: (mount: PoApiMount) => {
    onNotice: (message: string) => void;
    onPackageFailed: (failure: PoServerPackageFailure) => void;
  };
  serveScope: (
    suppliedContext?: PoApiContext,
    packages?: readonly (PoEffectServerPlugin | LoadedServerPackage)[],
  ) => Promise<void>;
  servedScope: (mount: PoApiMount) => PoServerScope;
  installPackages: (
    mount: PoApiMount,
    packages: readonly (PoEffectServerPlugin | LoadedServerPackage)[],
  ) => Promise<readonly string[]>;
  uninstallPackages: (mount: PoApiMount, names: readonly string[]) => Promise<readonly string[]>;
  shutdownHub: () => Promise<void>;
}

/** One headless hub's shared closure state: every mutable local and inner closure of createHeadlessHub. */
export type HeadlessHubState = HeadlessHubData & HeadlessHubMutable & HeadlessHubClosures;
