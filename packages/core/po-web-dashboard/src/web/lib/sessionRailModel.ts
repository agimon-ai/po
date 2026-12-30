import {
  COORDINATOR_SESSION_PROVENANCE,
  VOICE_ORCHESTRATOR_SESSION_PROVENANCE,
  WORKFLOW_STEP_SESSION_PROVENANCE,
} from '@agimon-ai/po-core/hubChannel';
import {
  t,
  type SessionSetupActionContribution,
  type WebPluginSessionOption,
  type WebTemplateRail,
  type WebTemplateRailPendingSetup,
  type WebTemplateRailPinnedSession,
  type WebTemplateRailSession,
  type WebTemplateRailWorkspace,
} from '@agimon-ai/po-core/web';

import type { SessionSummary, WorkspaceSummary } from '../../types/hub';
import { assistantLabels } from './assistantIdentity';
import { dashboardLogger } from './dashboardLogger';
import { defaultHostId, splitHostId } from './hostIdentity';
import type { ProfileIdentity } from './sessionModel';
import {
  personaInitials,
  sessionIsRunning,
  sessionStatusClock,
  sessionStatusLine,
  summaryValueEqual,
  type AttachPhase,
  type StatusLineInput,
} from './sessionSummary';

/** Sessions recorded without a workspace are grouped under this id. */
export const LEGACY_WORKSPACE_ID = 'legacy-workspace';

/** One home target per computer, not one global coordinator flag for a merged rail. */
export function coordinatorHostTargets(
  workspaces: readonly WebTemplateRailWorkspace[],
  defaultHost: string | undefined,
  labels: Readonly<Record<string, string>>,
): NonNullable<WebTemplateRail['coordinatorHosts']> {
  return [...new Set([defaultHost, ...workspaces.map((workspace) => splitHostId(workspace.id)?.hostId)])].map(
    (hostId) => ({
      ...(hostId === undefined ? {} : { hostId }),
      label: hostId === undefined ? 'This computer' : (labels[hostId] ?? `Computer ${hostId.slice(0, 8)}`),
      coordinated: workspaces.some(
        (workspace) =>
          workspace.kind === 'session' &&
          splitHostId(workspace.id)?.hostId === hostId &&
          workspace.sessions.some((session) => session.coordinator),
      ),
    }),
  );
}

/** Why a new assistant in this workspace, or in Home without one, cannot act as coordinator; undefined when it can. */
export function assistantCoordinatorBlocked(
  target: { workspaceId?: string; hostId?: string },
  workspacesById: Readonly<Record<string, WorkspaceSummary>>,
  summaries: readonly SessionSummary[],
): string | undefined {
  const workspace = target.workspaceId === undefined ? undefined : workspacesById[target.workspaceId];
  if (workspace?.sandbox !== undefined) return 'Sandboxed workspaces cannot have a coordinator.';
  const taken = summaries.some((summary) => {
    if (summary.sessionProvenance !== COORDINATOR_SESSION_PROVENANCE || summary.workspaceId === undefined) return false;
    if (target.workspaceId !== undefined) return summary.workspaceId === target.workspaceId;
    return (
      workspacesById[summary.workspaceId]?.kind === 'session' &&
      splitHostId(summary.workspaceId)?.hostId === target.hostId
    );
  });
  if (!taken) return undefined;
  return workspace ? `${workspaceName(workspace)} already has a coordinator.` : 'Home already has a coordinator.';
}

/**
 * The rail order the 1-9 shortcuts index. A workflow step comes and goes with its step, so it takes
 * no digit and never shifts the digits of the sessions around it.
 */
export function railShortcutOrder(
  order: readonly string[],
  byId: Readonly<Record<string, { summary: Pick<SessionSummary, 'parentSessionId' | 'sessionProvenance'> }>>,
  pinnedIds?: readonly string[],
): string[] {
  const base = order.filter((id) => byId[id]?.summary.sessionProvenance !== WORKFLOW_STEP_SESSION_PROVENANCE);
  if (!pinnedIds || pinnedIds.length === 0) return base;
  const inBase = new Set(base);
  const pinned: string[] = [];
  const seen = new Set<string>();
  for (const id of pinnedIds) {
    if (seen.has(id) || !inBase.has(id)) continue;
    const summary = byId[id]?.summary;
    if (!summary || !isSessionPinnable(summary, false)) continue;
    seen.add(id);
    pinned.push(id);
  }
  return pinned.length === 0 ? base : [...pinned, ...base.filter((id) => !seen.has(id))];
}

export interface RailSessionInput {
  summary: SessionSummary;
  attach: AttachPhase;
  canInteract?: boolean;
}

/** A restart the rail asked for: in flight, or failed with a reason. */
export interface RailRestartState {
  restarting: boolean;
  error?: string;
}

export interface SessionRailModelInput {
  assistantOff?: ReadonlySet<string>;
  attentionCounts?: ReadonlyMap<string, number>;
  /** Rail order across every workspace; positions become the 1-9 ordinals. */
  order: readonly string[];
  byId: Readonly<Record<string, RailSessionInput>>;
  activeId: string | null;
  /** Live execution from the focused conversation can precede a directory update. */
  activeOperation?: boolean;
  workspaceOrder: readonly string[];
  workspacesById: Readonly<Record<string, WorkspaceSummary>>;
  /** Sessions rendered under a parent, each mapped to the row it renders under. */
  nested: ReadonlyMap<string, string>;
  /** Sessions whose raw parent chain crossed a hidden workflow step before reparenting. */
  viaWorkflowStep?: ReadonlySet<string>;
  /** When the status copy is read; a card's `clock` keeps it current after that. */
  now: number;
  restarts: Readonly<Record<string, RailRestartState>>;
  /** Loaded profile avatars by session id. */
  avatarUrls: Readonly<Record<string, string>>;
  portraits?: ReadonlyMap<string, ProfileIdentity>;
  /** Pinned session IDs (newest pin first) for this person's active scope. */
  pinnedIds?: readonly string[] | ReadonlySet<string>;
}

/** Top-level regular and coordinator sessions: excludes nested children and other special provenances. */
export function isSessionPinnable(
  summary: Pick<SessionSummary, 'parentSessionId' | 'sessionProvenance'>,
  nested: boolean,
): boolean {
  return (
    !nested &&
    summary.parentSessionId === undefined &&
    (summary.sessionProvenance === undefined || summary.sessionProvenance === COORDINATOR_SESSION_PROVENANCE)
  );
}

/** Regular top-level sessions only: excludes coordinators, nested children, and special provenances. */
export function isRegularSessionPinnable(
  summary: Pick<SessionSummary, 'parentSessionId' | 'sessionProvenance'>,
  nested: boolean,
): boolean {
  return !nested && summary.parentSessionId === undefined && summary.sessionProvenance === undefined;
}

export function workspaceName(workspace: Pick<WorkspaceSummary, 'root' | 'name'>): string {
  if (workspace.name) return workspace.name;
  const trimmed = workspace.root.replace(/\/+$/u, '');
  return trimmed.slice(trimmed.lastIndexOf('/') + 1) || workspace.root;
}

type PendingSetup = NonNullable<SessionSummary['pendingSetups']>[number];

/** The installed package that claims a pending setup, from the session setup action fills' data. */
export function sessionSetupActionFor(
  contributions: readonly unknown[],
  setup: PendingSetup,
): SessionSetupActionContribution | undefined {
  for (const data of contributions) {
    const action = data as Partial<SessionSetupActionContribution> | undefined;
    if (typeof action?.claims !== 'function' || typeof action.remove !== 'function') continue;
    try {
      if (action.claims(setup)) return action as SessionSetupActionContribution;
    } catch (error) {
      // A package whose claim check throws does not own the setup.
      dashboardLogger.warn('Session setup action claim check threw; skipping contribution.', { error });
      continue;
    }
  }
  return undefined;
}

/** The status and recovery copy for a setup-only child reservation. */
export function pendingSetupView(setup: PendingSetup): WebTemplateRailPendingSetup {
  const setupType =
    setup.setupKind === 'existing-directory'
      ? 'conversation directory'
      : setup.setupKind === 'managed-worktree'
        ? 'automatic worktree'
        : 'conversation';
  const status =
    setup.status === 'failed'
      ? `${setupType} setup failed`
      : setup.status === 'interrupted'
        ? `${setupType} setup interrupted`
        : `${setupType} provisioning`;
  const recovery =
    setup.setupKind === undefined && setup.cwd !== undefined
      ? 'This existing setup has no verified provider. Inspect its ownership in Po before retrying.'
      : setup.errorCode === 'SESSION_UNAVAILABLE'
        ? 'The existing session is unavailable. Inspect or resume it in Po before retrying the conversation.'
        : setup.status === 'interrupted'
          ? 'Retry the authenticated conversation to resume this setup. The same setup will be reused.'
          : setup.setupKind === 'existing-directory'
            ? 'Inspect the selected directory, then retry the authenticated conversation. The same setup will be reused.'
            : 'Resolve the Git setup, then retry the authenticated conversation. The same setup will be reused.';
  const needsRecovery = setup.status === 'failed' || setup.status === 'interrupted';
  return {
    id: setup.id,
    name: setup.name,
    status,
    failed: setup.status === 'failed',
    ...(needsRecovery ? { recovery } : {}),
  };
}

/** One session's status copy and clock as its card shows them, for a surface that reads only that session. */
export function railSessionStatus(
  { summary, attach }: RailSessionInput,
  now: number,
): Pick<WebTemplateRailSession, 'status' | 'clock' | 'running' | 'statusTone' | 'backgroundJobs'> {
  // Live services are visible even when nothing awaits their completion.
  const jobs = summary.backgroundJobs;
  const statusInput: StatusLineInput = {
    attach,
    // An empty list means only terminal handoffs remain. Older hosts send just the ownership flag.
    backgroundWorkActive: jobs ? jobs.length > 0 : summary.backgroundWorkActive,
    ...(jobs?.length ? { backgroundSince: Math.min(...jobs.map((job) => job.since)) } : {}),
    phase: summary.phase,
    phaseSince: summary.phaseSince,
    awaitingInput: summary.awaitingInput,
    everPrompted: summary.everPrompted,
    lastSettledAt: summary.lastSettledAt,
    dormant: summary.dormant,
    ...(summary.activity === undefined ? {} : { activity: summary.activity }),
    ...(summary.pendingApprovalCount === undefined ? {} : { pendingApprovals: summary.pendingApprovalCount }),
  };
  const clock = sessionStatusClock(statusInput);
  const statusTone =
    attach !== 'refused' &&
    summary.dormant !== true &&
    !summary.awaitingInput &&
    (summary.pendingApprovalCount ?? 0) === 0 &&
    summary.phase === 'idle'
      ? summary.activity?.tone
      : undefined;
  return {
    status: sessionStatusLine(statusInput, now),
    ...(jobs?.length && clock && summary.phase === 'idle' ? { backgroundJobs: jobs.map((job) => job.name) } : {}),
    ...(clock === undefined ? {} : { clock }),
    running: sessionIsRunning(statusInput),
    ...(statusTone === undefined ? {} : { statusTone }),
  };
}

/**
 * Live sessions on one computer (`hostId`, undefined for the page's own, which is the default host when the page has
 * only a remote one) but `excludeId`, in rail order: the sessions a global server method of that computer can reach.
 */
export function liveSessionOptions(
  sessions: { order: readonly string[]; byId: Readonly<Record<string, RailSessionInput>> },
  workspaces: Readonly<Record<string, WorkspaceSummary>>,
  excludeId: string | null,
  hostId: string | undefined,
  now: number,
): WebPluginSessionOption[] {
  const host = hostId ?? defaultHostId();
  return sessions.order.flatMap((id) => {
    const meta = sessions.byId[id];
    if (id === excludeId || meta === undefined || meta.summary.dormant || splitHostId(id)?.hostId !== host) return [];
    const { summary } = meta;
    const workspace = summary.workspaceId === undefined ? undefined : workspaces[summary.workspaceId];
    const status = railSessionStatus(meta, now).status;
    return [
      {
        id,
        name: summary.name,
        detail:
          workspace?.kind === 'session' || workspace === undefined ? status : `${workspaceName(workspace)} · ${status}`,
        state: summary.awaitingInput ? 'waiting' : summary.phase === 'idle' ? 'idle' : 'running',
        ...(summary.workspaceId === undefined ? {} : { workspaceId: summary.workspaceId }),
      },
    ];
  });
}

/** Total positive asks across all sources published on a session summary. */
export function pendingAsksCount(pendingAsks: Readonly<Record<string, number>> | undefined): number {
  if (pendingAsks === undefined) return 0;
  let total = 0;
  for (const count of Object.values(pendingAsks)) {
    if (Number.isSafeInteger(count) && count > 0) total += count;
  }
  return total;
}

/**
 * What the Activity face holds for the person: each pending approval and per-source ask,
 * plus background work that needs them (such as a failed workflow) while the agent itself is idle.
 */
export function activityWaitingCount(summary: SessionSummary | undefined): number {
  if (summary === undefined) return 0;
  const attention = summary.activity?.attention === true && summary.phase === 'idle' && summary.dormant !== true;
  return (summary.pendingApprovalCount ?? 0) + pendingAsksCount(summary.pendingAsks) + (attention ? 1 : 0);
}

/** Everything waiting on the person in one session: the Activity count plus an open question. */
export function sessionWaitingCount(summary: SessionSummary): number {
  return activityWaitingCount(summary) + (summary.awaitingInput ? 1 : 0);
}

/** Assistant cues for a rail card. Older hosts omit these fields, so the card renders as a normal session. */
function assistantFields(
  summary: SessionSummary,
): Pick<WebTemplateRailSession, 'assistant' | 'dormant' | 'wakePeriodMs'> {
  // po-assistant-terminology: ignore - legacy wire field on SessionSummarySchema
  const marker = summary.bot;
  const wakePeriodMs = marker?.wakePeriodMs;
  return {
    ...(marker === undefined ? {} : { assistant: true }),
    ...(summary.dormant === true ? { dormant: true } : {}),
    ...(typeof wakePeriodMs === 'number' && wakePeriodMs > 0 ? { wakePeriodMs } : {}),
  };
}

function sessionView(
  id: string,
  ordinal: number,
  input: SessionRailModelInput,
  labels: ReturnType<typeof assistantLabels>,
  workspaceEligible = false,
): WebTemplateRailSession {
  const stored = input.byId[id]!;
  // Never time the new operation from the previous idle transition.
  const entry: RailSessionInput =
    id === input.activeId &&
    input.activeOperation &&
    stored.attach === 'attached' &&
    !stored.summary.dormant &&
    stored.summary.phase === 'idle'
      ? { ...stored, summary: { ...stored.summary, phase: 'turn', phaseSince: '' } }
      : stored;
  const { summary, attach } = entry;
  const restart = input.restarts[id];
  const restarting = restart?.restarting === true;
  const live = railSessionStatus(entry, input.now);
  const status = restarting ? 'restarting…' : live.status;
  const clock = restarting ? undefined : live.clock;
  const parentId = input.nested.get(id);
  const nested = parentId !== undefined;
  const pinEligible = isSessionPinnable(summary, nested);
  const pinned =
    pinEligible &&
    (Array.isArray(input.pinnedIds)
      ? input.pinnedIds.includes(id)
      : input.pinnedIds instanceof Set && input.pinnedIds.has(id));
  const candidate = input.portraits?.get(id);
  const portrait =
    !summary.dormant &&
    attach === 'attached' &&
    candidate &&
    (summary.profile ? summary.profile.name === candidate.profile : input.activeId === id)
      ? candidate
      : undefined;
  const profile = summary.profile ?? (portrait ? { name: portrait.profile, displayName: portrait.name } : undefined);
  const label = profile === undefined ? undefined : (profile.displayName ?? portrait?.name ?? profile.name);
  const avatarUrl = input.avatarUrls[id] ?? portrait?.icon;
  const who = labels.get(id);
  // A summary's open question may already be represented in the contributed queue.
  const waiting =
    attach === 'refused' || restarting
      ? 0
      : Math.max(sessionWaitingCount(summary), input.attentionCounts?.get(id) ?? 0);
  const lastActivityAt = Date.parse(summary.updatedAt);
  const move = sessionMoveTarget(summary, input.workspacesById, input.workspaceOrder);
  return {
    id,
    name: summary.name,
    canInteract: entry.canInteract === true,
    ...(move === undefined ? {} : { move }),
    ordinal,
    active: id === input.activeId,
    ...(input.assistantOff?.has(id) ? { assistantOff: true } : {}),
    nested,
    ...(parentId === undefined ? {} : { parentId }),
    ...(nested && summary.sessionProvenance !== undefined ? { provenance: summary.sessionProvenance } : {}),
    ...(nested && summary.workflowStep !== undefined ? { workflowStep: summary.workflowStep } : {}),
    ...(summary.workflows?.length ? { workflows: summary.workflows } : {}),
    ...(input.viaWorkflowStep?.has(id) ? { viaWorkflowStep: true as const } : {}),
    ...(summary.sessionProvenance === COORDINATOR_SESSION_PROVENANCE ? { coordinator: true } : {}),
    ...assistantFields(summary),
    ...(who === undefined ? {} : { identity: { ...who, initials: personaInitials(who.name) } }),
    coordinatorEligible:
      workspaceEligible &&
      !nested &&
      summary.parentSessionId === undefined &&
      (summary.sessionProvenance === undefined || summary.sessionProvenance === COORDINATOR_SESSION_PROVENANCE),
    status,
    ...(clock === undefined ? {} : { clock }),
    running: !restarting && live.running === true,
    ...(!restarting && live.backgroundJobs ? { backgroundJobs: live.backgroundJobs } : {}),
    ...(!restarting && live.statusTone !== undefined ? { statusTone: live.statusTone } : {}),
    // A failed run raises attention too, so a workflow's own session says when it really asks something.
    ...(nested &&
    summary.sessionProvenance === 'workflow-session' &&
    (summary.awaitingInput || (summary.pendingApprovalCount ?? 0) > 0)
      ? { statusTone: 'waiting' as const }
      : {}),
    ...(summary.voicePresence === undefined ? {} : { voicePresence: summary.voicePresence }),
    // The same priority the status copy uses: a refusal outranks the question,
    // and a restarting card is describing the restart, not the run it ended.
    awaitingInput: waiting > 0,
    ...(waiting > 0 ? { waitingCount: waiting } : {}),
    ...(Number.isNaN(lastActivityAt) ? {} : { lastActivityAt }),
    restarting,
    restartBlocked: summary.dormant !== true && summary.phase !== undefined && summary.phase !== 'idle',
    ...(restart?.error === undefined ? {} : { error: restart.error }),
    ...(summary.git === undefined ? {} : { git: { branch: summary.git.branch, dirty: summary.git.dirty } }),
    ...(summary.groups === undefined || summary.groups.length === 0 ? {} : { groups: summary.groups }),
    ...(profile === undefined || label === undefined
      ? {}
      : {
          profile: {
            name: profile.name,
            label,
            initials: personaInitials(label),
            ...(avatarUrl === undefined ? {} : { avatarUrl }),
          },
        }),
    pendingSetups: (summary.pendingSetups ?? []).map(pendingSetupView),
    ...(pinEligible ? { pinEligible: true } : {}),
    ...(pinned ? { pinned: true } : {}),
  };
}

/** Headerless session scopes first, ordinary workspaces in host order, and legacy sessions last. */
export function buildRailWorkspaces(input: SessionRailModelInput): WebTemplateRailWorkspace[] {
  const orderedPins =
    input.pinnedIds === undefined ? undefined : Array.isArray(input.pinnedIds) ? input.pinnedIds : [...input.pinnedIds];
  const ordinals = new Map(railShortcutOrder(input.order, input.byId, orderedPins).map((id, index) => [id, index + 1]));
  const labels = assistantLabels(
    input.order.flatMap((id) => {
      const summary = input.byId[id]?.summary;
      if (summary === undefined) return [];
      const portrait = input.portraits?.get(id);
      const workspace = summary.workspaceId === undefined ? undefined : input.workspacesById[summary.workspaceId];
      return [
        {
          id,
          summary,
          ...(portrait === undefined || portrait.profile !== summary.profile?.name
            ? {}
            : { displayName: portrait.name }),
          ...(workspace === undefined ? {} : { workspace: workspaceName(workspace) }),
        },
      ];
    }),
  );
  const grouped = new Set<string>();
  const workspaces: WebTemplateRailWorkspace[] = [];
  for (const workspaceId of input.workspaceOrder) {
    const workspace = input.workspacesById[workspaceId];
    if (workspace === undefined) continue;
    const ids = input.order.filter((id) => input.byId[id]?.summary.workspaceId === workspaceId);
    if (workspace.kind === 'session' && ids.length === 0) continue;
    if (
      !ids.length &&
      Object.values(input.byId).some(
        ({ summary }) =>
          summary.workspaceId === workspaceId && summary.sessionProvenance === VOICE_ORCHESTRATOR_SESSION_PROVENANCE,
      )
    )
      continue;
    for (const id of ids) grouped.add(id);
    const sessions = ids.map((id) =>
      sessionView(
        id,
        ordinals.get(id) ?? 0,
        input,
        labels,
        workspace.sandbox === undefined && (workspace.kind === 'session' || workspace.available !== false),
      ),
    );
    // A session scope renders without a header, so its cards keep their own branch.
    const git = workspace.kind === 'session' ? undefined : sharedGit(sessions);
    workspaces.push({
      id: workspaceId,
      ...(workspace.kind === undefined ? {} : { kind: workspace.kind }),
      name: workspaceName(workspace),
      root: workspace.root,
      available: workspace.available !== false,
      legacy: false,
      ...(workspace.sandbox === undefined ? {} : { sandboxed: true }),
      canAddCoordinator:
        workspace.kind !== 'session' &&
        workspace.available !== false &&
        workspace.sandbox === undefined &&
        !Object.values(input.byId).some(
          ({ summary }) =>
            summary.workspaceId === workspaceId && summary.sessionProvenance === COORDINATOR_SESSION_PROVENANCE,
        ),
      ...(git === undefined ? {} : { git }),
      sessions,
    });
  }
  workspaces.sort((left, right) => Number(right.kind === 'session') - Number(left.kind === 'session'));
  const legacy = input.order.filter((id) => !grouped.has(id) && input.byId[id] !== undefined);
  if (legacy.length > 0) {
    const root = input.byId[legacy[0]!]!.summary.cwd;
    workspaces.push({
      id: LEGACY_WORKSPACE_ID,
      name: workspaceName({ root }),
      root,
      available: false,
      legacy: true,
      canAddCoordinator: false,
      sessions: legacy.map((id) => sessionView(id, ordinals.get(id) ?? 0, input, labels)),
    });
  }
  return workspaces;
}

/**
 * Projects ordered host-qualified pinned session IDs (newest pin first) against the currently
 * visible workspaces. Reuses each memoized session object and omits IDs that are absent or
 * ineligible without mutating the caller's list.
 */
export function buildPinnedRailSessions(
  workspaces: readonly WebTemplateRailWorkspace[],
  pinnedIds: readonly string[],
  hostLabels?: Readonly<Record<string, string>>,
  hostForId?: Readonly<Record<string, string>>,
): WebTemplateRailPinnedSession[] {
  if (pinnedIds.length === 0) return [];
  const hostIdFor = (sessionId: string): string | undefined => hostForId?.[sessionId] ?? splitHostId(sessionId)?.hostId;
  const byId = new Map<string, { session: WebTemplateRailSession; workspace: WebTemplateRailWorkspace }>();
  const distinctHosts = new Set<string>();
  for (const workspace of workspaces) {
    for (const session of workspace.sessions) {
      byId.set(session.id, { session, workspace });
      distinctHosts.add(hostIdFor(session.id) ?? '');
    }
  }
  const showHost = distinctHosts.size > 1;
  const seen = new Set<string>();
  const result: WebTemplateRailPinnedSession[] = [];
  for (const id of pinnedIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const match = byId.get(id);
    if (match === undefined || match.session.pinEligible !== true) continue;
    const { session, workspace } = match;
    const hostId = hostIdFor(session.id);
    const workspaceName = workspace.kind === 'session' ? undefined : workspace.name;
    const hostLabel = showHost
      ? hostId === undefined
        ? (hostLabels?.[defaultHostId() ?? ''] ?? t('webDashboard.pinned.thisComputer', 'This computer'))
        : (hostLabels?.[hostId] ?? `Computer ${hostId.slice(0, 8)}`)
      : undefined;
    result.push({
      session,
      workspaceId: workspace.id,
      ...(workspaceName === undefined ? {} : { workspaceName }),
      ...(hostId === undefined ? {} : { hostId }),
      ...(hostLabel === undefined ? {} : { hostLabel }),
    });
  }
  return result;
}

/** Versioned device-local storage key shared by web and native pin stores. */
export const SESSION_PINS_STORAGE_KEY = 'po.session-pins.v1';
/** Bounded number of pinned session IDs remembered per account scope. */
export const SESSION_PINS_LIMIT = 50;
/** Scope key for signed-out / local-only sessions. */
export const LOCAL_PIN_SCOPE = 'local';

const FORBIDDEN_SCOPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Parses `{ version: 1, scopes: Record<string, string[]> }`, returning empty on missing, corrupt, or unknown version. */
export function parseSessionPinsPayload(raw: string | null | undefined): Record<string, readonly string[]> {
  if (typeof raw !== 'string' || raw.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const record = parsed as Record<string, unknown>;
    if (record['version'] !== 1) return {};
    const scopesRaw = record['scopes'];
    if (typeof scopesRaw !== 'object' || scopesRaw === null || Array.isArray(scopesRaw)) return {};
    const scopes: Record<string, readonly string[]> = {};
    for (const [scopeKey, value] of Object.entries(scopesRaw as Record<string, unknown>)) {
      if (!scopeKey || FORBIDDEN_SCOPE_KEYS.has(scopeKey) || !Array.isArray(value)) continue;
      const seen = new Set<string>();
      const ids: string[] = [];
      for (const item of value) {
        if (typeof item !== 'string') continue;
        const trimmed = item.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        ids.push(trimmed);
        if (ids.length >= SESSION_PINS_LIMIT) break;
      }
      if (ids.length > 0) scopes[scopeKey] = ids;
    }
    return scopes;
  } catch {
    return {};
  }
}

/** Serializes scoped session pin lists into the version-1 persistence payload. */
export function serializeSessionPinsPayload(scopes: Readonly<Record<string, readonly string[]>>): string {
  return JSON.stringify({ version: 1, scopes });
}

/** Returns updated scopes with `sessionId` pinned (moved to front, capped at 50) or unpinned. */
export function updatePinnedScopes(
  scopes: Readonly<Record<string, readonly string[]>>,
  scopeKey: string,
  sessionId: string,
  pinned: boolean,
): Record<string, readonly string[]> {
  const id = sessionId.trim();
  const next: Record<string, readonly string[]> = { ...scopes };
  if (!scopeKey || FORBIDDEN_SCOPE_KEYS.has(scopeKey) || !id) return next;
  const current = Object.hasOwn(scopes, scopeKey) ? (scopes[scopeKey] ?? []) : [];
  const list = pinned
    ? [id, ...current.filter((entry) => entry !== id)].slice(0, SESSION_PINS_LIMIT)
    : current.filter((entry) => entry !== id);
  if (list.length === 0) delete next[scopeKey];
  else next[scopeKey] = list;
  return next;
}

/** Group by branch because sessions can report working tree changes at different times. */
function sharedGit(sessions: readonly WebTemplateRailSession[]): WebTemplateRailWorkspace['git'] {
  const top = sessions.filter((session) => !session.nested);
  const first = top[0]?.git;
  if (top.length < 2 || first === undefined) return undefined;
  if (!top.every(({ git }) => git?.branch === first.branch)) return undefined;
  return { branch: first.branch, dirty: top.some(({ git }) => git?.dirty) };
}

/**
 * `next` with every session and workspace from `previous` whose content did not
 * change kept as the same object, so a memoized card renders again only when
 * its own session moved rather than on every push to any session.
 */
export function reuseRailWorkspaces(
  previous: readonly WebTemplateRailWorkspace[],
  next: readonly WebTemplateRailWorkspace[],
): WebTemplateRailWorkspace[] {
  const previousSessions = new Map(
    previous.flatMap(({ sessions }) => sessions.map((session) => [session.id, session])),
  );
  const previousWorkspaces = new Map(previous.map((workspace) => [workspace.id, workspace]));
  return next.map((workspace) => {
    const sessions = workspace.sessions.map((session) => {
      const before = previousSessions.get(session.id);
      return before !== undefined && summaryValueEqual(before, session) ? before : session;
    });
    const before = previousWorkspaces.get(workspace.id);
    const unchanged =
      before !== undefined &&
      before.sessions.length === sessions.length &&
      sessions.every((session, index) => session === before.sessions[index]) &&
      summaryValueEqual({ ...before, sessions: [] }, { ...workspace, sessions: [] });
    return unchanged ? before : { ...workspace, sessions };
  });
}

/** Shared web/native destination policy. The server remains the authority at submission. */
export function sessionMoveTarget(
  summary: SessionSummary,
  workspacesById: Readonly<Record<string, WorkspaceSummary>>,
  workspaceOrder: readonly string[],
): WebTemplateRailSession['move'] {
  const source = summary.workspaceId === undefined ? undefined : workspacesById[summary.workspaceId];
  return source === undefined || source.sandbox !== undefined || source.available === false
    ? undefined
    : {
        workspaceName: workspaceName(source),
        blocked: summary.dormant !== true && summary.phase !== 'idle',
        destinations: workspaceOrder.flatMap((workspaceId) => {
          const workspace = workspacesById[workspaceId];
          return workspace &&
            workspaceId !== source.id &&
            workspace.kind !== 'session' &&
            workspace.available !== false &&
            workspace.sandbox === undefined &&
            splitHostId(workspaceId)?.hostId === splitHostId(summary.id)?.hostId
            ? [{ id: workspaceId, name: workspaceName(workspace), root: workspace.root }]
            : [];
        }),
      };
}

export interface TeamHostActivity {
  hostId: string;
  name: string;
  kind: 'node' | 'cloud';
  sessions: readonly { id: string; name: string; subjects: ReadonlySet<string> }[];
}

/** Use only explicit grants from owner reads. Never infer participation from visibility. */
export async function nodeTeamActivity(
  hosts: readonly { id: string; name: string }[],
  summaries: readonly Pick<SessionSummary, 'id' | 'name' | 'workspaceId'>[],
  team: { issuer: string; id: string },
  read: (
    id: string,
    workspaceId: string,
    hostId: string,
    signal: AbortSignal,
  ) => Promise<{
    owner?: { org?: string; issuer: string };
    level: string;
    view?: readonly string[];
    interact: readonly string[];
  }>,
  signal: AbortSignal,
): Promise<TeamHostActivity[]> {
  const result: TeamHostActivity[] = [];
  // A partial read is not a zero count. Omit the entire host.
  hostsLoop: for (const host of hosts) {
    const sessions: TeamHostActivity['sessions'][number][] = [];
    for (const summary of summaries) {
      if (splitHostId(summary.id)?.hostId !== host.id) continue;
      if (signal.aborted) return [];
      if (!summary.workspaceId || splitHostId(summary.workspaceId)?.hostId !== host.id) continue hostsLoop;
      let access;
      try {
        access = await read(summary.id, summary.workspaceId, host.id, signal);
      } catch {
        if (signal.aborted) return [];
        dashboardLogger.warn('Team activity omitted because a host access read failed.');
        continue hostsLoop;
      }
      if (
        access.level !== 'own' ||
        access.owner?.issuer !== team.issuer ||
        access.owner.org !== team.id ||
        !Array.isArray(access.interact) ||
        !Array.isArray(access.view ?? [])
      )
        continue hostsLoop;
      sessions.push({
        id: summary.id,
        name: summary.name || summary.id,
        subjects: new Set([...(access.view ?? []), ...access.interact]),
      });
    }
    if (sessions.length) result.push({ hostId: host.id, name: host.name, kind: 'node', sessions });
  }
  return signal.aborted ? [] : result;
}

export function teammateSessions(host: TeamHostActivity, userId: string) {
  return host.sessions.filter(
    (session) => splitHostId(session.id)?.hostId === host.hostId && session.subjects.has(userId),
  );
}
