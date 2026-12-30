import type { ProtocolLink } from '@agimon-ai/po-contract';
import type { PoProtocolServer } from '@agimon-ai/po-transport';

import { poScopeToWire } from '../exports/pluginProtocol';
import type { HubLifecycleSnapshot, HubSessionView } from '../exports/sessionProtocol';
import type { PoClientMetadata } from '../schemas/clientMetadata';
import type { PoSessionIdentity } from '../schemas/hubChannelPresence';
import type { HumanActor } from '../schemas/humanIdentity';
import type { OpenSessionRecord } from '../schemas/openSessionRecord';
import type { PoSocketMount } from '../schemas/packageApi';
import type { ServerTelemetry } from '../services/serverTelemetry';
import { SESSION_READS } from './agentSessionServe';
import type { SessionCollaborationHandlers } from './headlessCollaboration';
import type { HeadlessHub, HeadlessHubSession, HeadlessSessionProfile } from './headlessHub';
import type { ThreadJournals } from './threadJournals';

// ponytail: unacknowledged notices beyond this drop oldest first; raise it if a client misses dialogs.
export const MAX_PENDING_NOTICES = 64;
const PUBLIC_LIFECYCLE_REASONS: readonly NonNullable<HubLifecycleSnapshot['reason']>[] = [
  'profile_timeout',
  'recovery_timeout',
  'profile_source_failed',
  'profile_changed',
  'provider_not_ready',
  'plugin_not_ready',
  'profile_missing',
  'profile_not_applied',
  'open_failed',
  'stop_failed',
];

export function sameRowValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index++) {
      if (!sameRowValue(left[index], right[index])) return false;
    }
    return true;
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  for (const key of leftKeys) {
    if (!Object.hasOwn(rightObj, key) || !sameRowValue(leftObj[key], rightObj[key])) return false;
  }
  return true;
}

export function reconcileRowMap<T>(
  previous: Record<string, T>,
  computed: Record<string, T>,
  nullPrototype = false,
): { changed: boolean; next: Record<string, T> } {
  const next: Record<string, T> = nullPrototype ? Object.create(null) : {};
  let changed = false;
  let count = 0;
  for (const key of Object.keys(computed)) {
    count += 1;
    const candidate = computed[key]!;
    if (Object.hasOwn(previous, key) && sameRowValue(previous[key], candidate)) {
      next[key] = previous[key]!;
    } else {
      next[key] = candidate;
      changed = true;
    }
  }
  if (!changed && Object.keys(previous).length !== count) changed = true;
  return { changed, next: changed ? next : previous };
}

export function lifecycleRow(snapshot: ReturnType<HeadlessHub['lifecycle']['list']>[number]): HubLifecycleSnapshot {
  const reason = PUBLIC_LIFECYCLE_REASONS.find((code) => code === snapshot.reason);
  return {
    sessionId: snapshot.sessionId,
    state: snapshot.state,
    since: snapshot.since,
    attemptId: snapshot.attemptId,
    ...(snapshot.trigger === undefined ? {} : { trigger: snapshot.trigger }),
    ...(reason === undefined ? {} : { reason }),
  };
}

const identityView = ({ personaName, position }: PoSessionIdentity): NonNullable<HubSessionView['identity']> => ({
  ...(personaName === undefined ? {} : { personaName }),
  ...(position === undefined ? {} : { position: { id: position.id, title: position.title } }),
});

export function sessionView(session: HeadlessHubSession): HubSessionView {
  let nativeComposition: HubSessionView['nativeComposition'];
  if (session.nativeComposition !== undefined) {
    const { uiEntry: _uiEntry, ...rest } = session.nativeComposition;
    nativeComposition = { ...rest, scope: poScopeToWire(rest.scope) };
  }
  return {
    id: session.id,
    ...(session.workspaceId === undefined ? {} : { workspaceId: session.workspaceId }),
    ...(session.webComposition === undefined
      ? {}
      : { webComposition: { ...session.webComposition, scope: poScopeToWire(session.webComposition.scope) } }),
    ...(nativeComposition === undefined ? {} : { nativeComposition }),
    name: session.name,
    cwd: session.cwd,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt ?? session.createdAt,
    phase: session.phase ?? 'idle',
    phaseSince: session.phaseSince ?? session.createdAt,
    attach: 'attached',
    pendingMessageCount: session.pendingMessageCount ?? 0,
    everPrompted: session.everPrompted ?? false,
    awaitingInput: session.awaitingInput ?? false,
    ...(session.lastSettledAt === undefined ? {} : { lastSettledAt: session.lastSettledAt }),
    // null: the host has not reported yet (extra key keeps po.hub@1 valid); omitted: an older host without the field.
    ...(session.backgroundWorkActive === undefined
      ? {}
      : session.backgroundWorkActive === null
        ? { backgroundWorkUnknown: true as const }
        : { backgroundWorkActive: session.backgroundWorkActive }),
    ...(session.backgroundJobs === undefined ? {} : { backgroundJobs: [...session.backgroundJobs] }),
    ...(session.git === undefined ? {} : { git: { branch: session.git.branch, dirty: session.git.dirty } }),
    ...(session.profile === undefined
      ? {}
      : {
          profile: {
            name: session.profile.name,
            ...(session.profile.displayName === undefined ? {} : { displayName: session.profile.displayName }),
            ...(session.profile.iconVersion === undefined ? {} : { iconVersion: session.profile.iconVersion }),
          },
        }),
    ...(session.parentSessionId === undefined ? {} : { parentSessionId: session.parentSessionId }),
    ...(session.sessionProvenance === undefined ? {} : { sessionProvenance: session.sessionProvenance }),
    ...(session.workflowStep === undefined ? {} : { workflowStep: { ...session.workflowStep } }),
    ...(session.interaction === undefined ? {} : { interaction: session.interaction }),
    ...(session.groups === undefined || session.groups.length === 0 ? {} : { groups: [...session.groups] }),
    ...(session.pendingSetups === undefined
      ? {}
      : {
          pendingSetups: session.pendingSetups.map((setup) => ({
            id: setup.id,
            name: setup.name,
            createdAt: setup.createdAt,
            ...(setup.cwd === undefined ? {} : { cwd: setup.cwd }),
            ...(setup.setupKind === undefined ? {} : { setupKind: setup.setupKind }),
            ...(setup.status === undefined ? {} : { status: setup.status }),
            ...(setup.errorCode === undefined ? {} : { errorCode: setup.errorCode }),
          })),
        }),
    ...(session.activity === undefined
      ? {}
      : {
          activity: {
            label: session.activity.label,
            ...(session.activity.attention === true ? { attention: true } : {}),
            ...(session.activity.since === undefined ? {} : { since: session.activity.since }),
          },
        }),
    ...(session.voicePresence === undefined
      ? {}
      : {
          voicePresence: {
            mode: session.voicePresence.mode,
            state: session.voicePresence.state,
          },
        }),
    ...(session.identity === undefined ? {} : { identity: identityView(session.identity) }),
    ...(session.pendingApprovalCount === undefined ? {} : { pendingApprovalCount: session.pendingApprovalCount }),
    ...(session.pendingAsks === undefined ? {} : { pendingAsks: { ...session.pendingAsks } }),
    ...(session.workflows === undefined ? {} : { workflows: session.workflows.map((run) => ({ ...run })) }),
  };
}

/**
 * A recorded session with no runtime behind it yet.
 *
 * Carries the same field set as a live session so the rail keys both by id and
 * swaps one for the other in place once the server reopens the journal.
 */
export function dormantView(
  record: OpenSessionRecord,
  pendingApprovalCount?: number,
  profile?: HeadlessSessionProfile,
  identity?: PoSessionIdentity,
  pendingAsks?: Readonly<Record<string, number>>,
): HubSessionView {
  return {
    id: record.sessionId,
    workspaceId: record.workspaceId,
    name: record.name,
    cwd: record.cwd,
    createdAt: record.createdAt,
    updatedAt: record.createdAt,
    phase: 'idle',
    phaseSince: record.createdAt,
    attach: 'attached',
    pendingMessageCount: 0,
    everPrompted: false,
    awaitingInput: false,
    dormant: true,
    ...(identity === undefined ? {} : { identity: identityView(identity) }),
    ...(pendingApprovalCount === undefined ? {} : { pendingApprovalCount }),
    ...(pendingAsks === undefined ? {} : { pendingAsks: { ...pendingAsks } }),
    ...(record.parentSessionId === undefined ? {} : { parentSessionId: record.parentSessionId }),
    ...(record.sessionProvenance === undefined ? {} : { sessionProvenance: record.sessionProvenance }),
    ...(record.workflowStep === undefined ? {} : { workflowStep: { ...record.workflowStep } }),
    ...(record.interaction === undefined ? {} : { interaction: record.interaction }),
    ...(record.groups === undefined || record.groups.length === 0 ? {} : { groups: [...record.groups] }),
    ...(profile === undefined
      ? {}
      : {
          profile: {
            name: profile.name,
            ...(profile.displayName === undefined ? {} : { displayName: profile.displayName }),
            ...(profile.iconVersion === undefined ? {} : { iconVersion: profile.iconVersion }),
          },
        }),
  };
}

/** Each restarted session host gets a new generation, so its projection starts fresh. */
const generations = new WeakMap<object, number>();
let nextGeneration = 0;
export function generationOf(host: object): number {
  let generation = generations.get(host);
  if (generation === undefined) {
    generation = nextGeneration++;
    generations.set(host, generation);
  }
  return generation;
}

export function permitsSession(
  hub: HeadlessHub,
  mount: PoSocketMount,
  sessionId: string,
  authorize: (id: string) => boolean = () => true,
): boolean {
  const session = hub.session(sessionId);
  return (
    session !== undefined &&
    authorize(sessionId) &&
    (mount.scope === 'host' ||
      (session.workspaceId === mount.workspaceId && (mount.scope === 'workspace' || mount.sessionId === sessionId)))
  );
}

export function permitsDormant(mount: PoSocketMount, record: OpenSessionRecord): boolean {
  if (mount.scope === 'host') return true;
  if (record.workspaceId !== mount.workspaceId) return false;
  return mount.scope === 'workspace' || mount.sessionId === record.sessionId;
}

/** What one upgraded connection may reach, decided from its request when it connected. */
export interface ConnectionAccess {
  /** Host-admitted identity only. Resolve its scope anew on each check. */
  readonly accountRelay?: import('../schemas/packageApiCaller').AccountRelayPrincipal;
  accountRelayScope?(
    principal: import('../schemas/packageApiCaller').AccountRelayPrincipal,
  ): import('../schemas/packageApiCaller').AccountRelayScope | undefined;
  readonly mediaIdentity?: import('../schemas/hubChannel').PoHubMediaIdentity;
  /** Host-admitted UI, never derived from client metadata. */
  readonly interactiveChannel?: 'web' | 'phone';
  /** Host-verified scalar claims for targeted revocation. Never derived from wire metadata. */
  readonly viewerIdentity?: Readonly<Record<string, string | number>>;
  /** Return true synchronously for a live lease. On renewal, recheck expiry, socket generation and
   * revocation before resolving true. False, throws and rejections close the link with 4401. */
  authorizeConnection?(direction: 'inbound' | 'outbound'): boolean | Promise<boolean>;
  /** Verified request actor, never client metadata. Absent on internal and mirrored links. */
  readonly humanActor?: HumanActor;
  /** Present only when the host attests to a local single-owner binding. */
  readonly receiptOwnerHostId?: string;
  readonly isActorCurrent?: (actor: HumanActor, sessionId: string) => boolean | Promise<boolean>;
  /** Self-reported display metadata, never an authorization principal. */
  readonly client?: PoClientMetadata;
  readonly mount: PoSocketMount;
  /** Evaluated for every call, including references taken before a Desktop claim. */
  authorizeSession(sessionId: string): boolean;
  /** Whether this connection may act in the session, not only watch it. Evaluated for every call. */
  authorizeInteract(sessionId: string): boolean;
  /** Whether this connection may call host and workspace packages. False for a teammate on a team host. */
  authorizeHost(): boolean;
  /** Session ownership never follows from host package or administrator access. */
  authorizeSessionOwner?(sessionId: string): boolean | Promise<boolean>;
  readonly collaborationAudience?: (
    sessionId: string,
  ) => Promise<{ hostMode: 'personal' | 'team' | 'cloud'; grantActorIds?: string[] }>;
  readonly validateRecipients?: (sessionId: string, actorIds: readonly string[]) => Promise<boolean>;
  /** Best-effort, policy-gated notification after durable delivery. Never include message content. */
  readonly notifyAttention?: (event: {
    sessionId: string;
    eventId: string;
    recipientId: string;
    kind: 'mention' | 'reply';
  }) => Promise<void>;
  readonly collaboration?: SessionCollaborationHandlers;
  /** Only for an explicitly trusted internal container bridge, never an external socket. */
  readonly internalContainerBridge?: true;
  /** Hosting wrappers can verify current owner-only authority independently of general package access. */
  authorizeHostOwner?(): boolean | Promise<boolean>;
  /** False once the caller lost its place on this host, such as a teammate removed from the team. */
  current(): boolean;
  authorizeDesktop(): boolean;
  authorizeComputerUse(sessionId: string): boolean;
  /**
   * Set only out of band by the host for a Cloud chat stream. It limits the connection to one session's chat:
   * no generic package call, channel, thread, revision or home read, and only the methods in `CLOUD_CHAT_METHODS`.
   */
  readonly cloudChat?: true;
}

/**
 * What a Cloud chat connection may call on its session: every read a viewer may make, and the prompt commands.
 * Reads such as stats and the command list are what a client asks for whenever it attaches.
 */
export const CLOUD_CHAT_METHODS: ReadonlySet<string> = new Set([
  ...SESSION_READS,
  'prompt',
  'steer',
  'followUp',
  'abort',
  'abortOperation',
]);

export interface Connection extends ConnectionAccess {
  readonly accountRelayApproval?: (sessionId: string) => boolean;
  readonly channelSubscriptions: Set<(sessionId: string, frameType: string) => boolean>;
  readonly mediaRegistration: (
    sessionId?: string,
    rotate?: boolean,
  ) => import('../schemas/hubChannel').PoHubMediaRegistration | undefined;
  /** Sessions this connection reached, rechecked when computer-use ownership changes. */
  /** Reference-counted active session holds for immediate revocation without monotonic growth. */
  readonly sessionHolds: Map<string, number>;
  trackSession(sessionId: string): () => void;
}

export type Principal = { connectionId: string };

/** Shared state every headless protocol handler group closes over. */
export interface HeadlessServeContext {
  readonly hub: HeadlessHub;
  readonly server: PoProtocolServer<Principal>;
  readonly threads: ThreadJournals;
  readonly sessionLists: Set<() => void>;
  readonly telemetry?: ServerTelemetry;
  readonly onNotice?: (message: string) => void;
  /** Opt-in diagnostics for authorized projections, not the (possibly much smaller) wire deltas. */
  readonly onChannelSize?: (sample: {
    connectionId: string;
    stage: 'bind' | 'refresh' | 'update';
    type: string;
    bytes: number;
  }) => void;
  readonly dormantSessions: () => readonly OpenSessionRecord[];
  readonly connectionOf: (principal: Principal) => Connection & { connectionId: string };
  readonly reachable: (connection: Connection, sessionId: string) => boolean;
}

/** Accept only canonical member ids from the session issuer. */
export function collaborationSubject(actorId: string, issuer: string): string | undefined {
  try {
    const pair: unknown = JSON.parse(actorId);
    if (Array.isArray(pair) && typeof pair[1] === 'string' && pair[1] && actorId === JSON.stringify([issuer, pair[1]]))
      return pair[1];
  } catch {
    return undefined;
  }
  return undefined;
}

/** Builds the out-of-band delta-resume key strictly from host-verified authority and mount. */
export function verifiedResumeIdentity(
  access: Pick<ConnectionAccess, 'cloudChat' | 'accountRelay' | 'receiptOwnerHostId' | 'mediaIdentity'>,
  mount: PoSocketMount,
): string | undefined {
  if (access.cloudChat) return undefined;
  const mountKey =
    mount.scope === 'host'
      ? 'host'
      : mount.scope === 'workspace'
        ? `workspace:${mount.workspaceId}`
        : `session:${mount.workspaceId}:${mount.sessionId}`;
  if (access.accountRelay) {
    return access.receiptOwnerHostId
      ? JSON.stringify(['relay', access.receiptOwnerHostId, access.mediaIdentity ?? null, mountKey])
      : undefined;
  }
  return access.mediaIdentity ? JSON.stringify(['actor', access.mediaIdentity, mountKey]) : undefined;
}

/** Wraps a protocol link with out-of-band connection authority and verified resume identity. */
export function acceptedTransportLink(
  reported: ProtocolLink,
  resumeIdentity: string | undefined,
  authorize: ConnectionAccess['authorizeConnection'],
  isLive: () => boolean,
  onDeny: () => void,
): ProtocolLink & Pick<ConnectionAccess, 'authorizeConnection'> & { readonly resumeIdentity?: string } {
  if (!authorize && resumeIdentity === undefined) return reported;
  return {
    ...reported,
    ...(resumeIdentity === undefined ? {} : { resumeIdentity }),
    ...(authorize
      ? {
          authorizeConnection: (direction: 'inbound' | 'outbound') => isLive() && authorize(direction),
          close(code?: number, reason?: string) {
            onDeny();
            reported.close(code, reason);
          },
        }
      : {}),
  };
}
