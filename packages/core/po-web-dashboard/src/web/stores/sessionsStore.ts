import {
  COORDINATOR_SESSION_PROVENANCE,
  VOICE_ORCHESTRATOR_SESSION_PROVENANCE,
  WORKFLOW_DISPATCHER_SESSION_PROVENANCE,
  WORKFLOW_STEP_SESSION_PROVENANCE,
} from '@agimon-ai/po-core/hubChannel';
import type { HubLifecycleSnapshot } from '@agimon-ai/po-core/sessionProtocol';
import { bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import { Duration, Effect, Schedule } from 'effect';

import type { SessionSummary, WorkspaceSummary } from '../../types/hub';
import { assistantName, assistantRole, isAssistantSummary } from '../lib/assistantIdentity';
import { recordBrowserError } from '../lib/browserTelemetry';
import { defaultHostId, qualifyHostId, splitHostId } from '../lib/hostIdentity';
import { bindHubMutationState } from '../lib/hubMutationState';
import { type HubAssistantSettingsEntry, subscribeHubAccessOwnerChange } from '../lib/protocolHubSocket';
import type { MentionableSession } from '../lib/sessionMentions';
import { hasSessionProtocol } from '../lib/sessionProtocolCommands';
import { railSessionStatus, workspaceName } from '../lib/sessionRailModel';
import { type AttachPhase, summaryValueEqual } from '../lib/sessionSummary';
import { traceStore } from '../lib/uiTrace';

const READY_CHECK_MS = 500;
const READY_TIMEOUT_MS = 30_000;

/** One rail entry: the hub's summary plus this page's view of its connection. */
export interface SessionMeta {
  summary: SessionSummary;
  /** Caller-specific UI rights, never persisted in the shared session summary. */
  canInteract?: boolean;
  /** summary.attach adjusted for sticky refusals and a lost page socket. */
  attach: AttachPhase;
  reason: string;
  /** Frames replayed into this page's timeline on the last subscribe. */
  replayed: number;
  /** Frames the hub's bounded ring lost before this page subscribed. */
  dropped: number;
}

export interface SessionsState {
  /** Session ids in rail order: each parent immediately followed by its children. */
  order: string[];
  byId: Record<string, SessionMeta>;
  activeId: string | null;
  /** Retained separately because permission and session projections may arrive in either order. */
  interactions?: Readonly<Record<string, boolean>>;
  /** Identity-only epoch bumped when a host's access owner is installed or released. */
  hostAuthOwnerEpochs?: Readonly<Record<string, number>>;
  /** Optional startup state, replaced independently of session and transport state. */
  lifecycle?: Readonly<Record<string, HubLifecycleSnapshot>>;
  /** Authorized host-scoped assistant settings, joined independently of hub session snapshot order. */
  assistantSettings?: Readonly<Record<string, HubAssistantSettingsEntry>>;
  /** Hosts that have bound the authorized assistant-settings feed (authoritative for absent rows). */
  assistantSettingsHosts?: Readonly<Record<string, boolean>>;
  /** URL/tab ownership stays with the parent when a tab focuses another session. */
  tabOwnerId?: string | null;
  /** Destination shown while an autonomous voice handoff changes route and media ownership. */
  transferringToId: string | null;
  /** False until the first snapshot; routing waits for it before redirecting. */
  hydrated: boolean;
  /** Sticky until the shell resets, including after the last session is removed. */
  hadSessions?: boolean;
  /** The server needs newer client code. Only a reload clears it. */
  updateRequired: boolean;
  updateRequiredHosts?: Readonly<Record<string, boolean>>;
}

/** The one reason every session shows once the server needs newer client code. */
export const UPDATE_REQUIRED_REASON = 'This app is older than the Po server. Update Po to reconnect.';

const initialState: SessionsState = {
  order: [],
  byId: {},
  activeId: null,
  transferringToId: null,
  hydrated: false,
  updateRequired: false,
};

export const sessionsStore = traceStore('sessions', new Store<SessionsState>(initialState));
bindHubMutationState(() => sessionsStore.state);
bindSessionApiWorkspace((sessionId) => sessionsStore.state.byId[sessionId]?.summary.workspaceId);
subscribeHubAccessOwnerChange((hostId) => markHostAuthOwnerChanged(hostId));

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asSummary(value: unknown): SessionSummary | undefined {
  if (!isRecord(value) || typeof value.id !== 'string' || value.id === '') return undefined;
  return value as unknown as SessionSummary;
}

/**
 * The parent this session nests under, or undefined when it renders at the top
 * level.
 *
 * A parent that has since closed, this session itself, a parent in another
 * workspace, or a cycle all resolve to undefined. The only safe failure is to
 * render the row where it can still be seen rather than to hide or duplicate it.
 */
export function resolveParentId(byId: Record<string, SessionMeta>, id: string, limit?: number): string | undefined {
  const parent = byId[id]?.summary.parentSessionId;
  if (
    parent === undefined ||
    parent === id ||
    byId[parent] === undefined ||
    byId[parent].summary.workspaceId !== byId[id].summary.workspaceId
  )
    return undefined;
  let hops = 0;
  const hopLimit = limit ?? Object.keys(byId).length;
  for (let at: string | undefined = parent; at !== undefined; at = byId[at]?.summary.parentSessionId) {
    if (at === id) return undefined;
    if (++hops > hopLimit) return undefined;
  }
  return parent;
}

/**
 * Internal sessions keep their history but take no rail row or keyboard ordinal. A workflow step's
 * session takes a row under its workflow while it runs; once released, it is read from the workflow.
 */
function railHidden(meta: SessionMeta): boolean {
  const provenance = meta.summary.sessionProvenance;
  return (
    (provenance === WORKFLOW_STEP_SESSION_PROVENANCE &&
      meta.summary.dormant === true &&
      (meta.summary.pendingApprovalCount ?? 0) === 0) ||
    provenance === WORKFLOW_DISPATCHER_SESSION_PROVENANCE ||
    provenance === VOICE_ORCHESTRATOR_SESSION_PROVENANCE
  );
}

/**
 * Where a session sits in the rail: under its nearest ancestor the rail shows.
 *
 * A fork or worktree a step session opens is a real session, and under a
 * parent the rail leaves out it would never be listed, so it moves up to the
 * first ancestor that is, or becomes a root.
 */
function railParentId(byId: Record<string, SessionMeta>, id: string, limit: number): string | undefined {
  let parent = resolveParentId(byId, id, limit);
  let hops = 0;
  while (parent !== undefined && railHidden(byId[parent]) && hops++ <= limit)
    parent = resolveParentId(byId, parent, limit);
  return parent;
}

/** Each nested rail row mapped to the row it renders under, matching `order`. */
export function railParentIds(byId: Record<string, SessionMeta>, order: readonly string[]): Map<string, string> {
  const parents = new Map<string, string>();
  const limit = Object.keys(byId).length;
  for (const id of order) {
    const parent = railParentId(byId, id, limit);
    if (parent !== undefined) parents.set(id, parent);
  }
  return parents;
}

/** Sessions whose raw parent chain crossed a hidden workflow step before reparenting. */
export function railViaWorkflowStepIds(byId: Record<string, SessionMeta>, order: readonly string[]): Set<string> {
  const viaStep = new Set<string>();
  const limit = Object.keys(byId).length;
  for (const id of order) {
    let parent = resolveParentId(byId, id, limit);
    let hops = 0;
    while (parent !== undefined && railHidden(byId[parent]) && hops++ <= limit) {
      if (byId[parent].summary.sessionProvenance === WORKFLOW_STEP_SESSION_PROVENANCE) {
        viaStep.add(id);
        break;
      }
      parent = resolveParentId(byId, parent, limit);
    }
  }
  return viaStep;
}

/**
 * The rail's order: roots by creation, each immediately followed by its own
 * children.
 *
 * Ordinal shortcuts index this array positionally, which is why a child sits
 * directly after its parent instead of in a separate group: a worktree spawned
 * from the focused session lands on the next digit. With no lineage present
 * every session is a root and this produces exactly the flat creation sort it
 * replaces.
 */
function sortedOrder(byId: Record<string, SessionMeta>): string[] {
  // A finished workflow step's session is read inside its workflow, never from the rail, so it
  // takes no row. It stays in `byId` for that view to follow. A workflow dispatcher is a
  // short-lived helper whose runs belong to its parent.
  const byCreation = (left: string, right: string): number => {
    const a = byId[left].summary;
    const b = byId[right].summary;
    return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
  };
  const children = new Map<string, string[]>();
  const roots: string[] = [];
  const ids = Object.keys(byId);
  for (const id of ids) {
    if (railHidden(byId[id])) continue;
    const parent = railParentId(byId, id, ids.length);
    if (parent === undefined) {
      roots.push(id);
      continue;
    }
    const siblings = children.get(parent);
    if (siblings === undefined) children.set(parent, [id]);
    else siblings.push(id);
  }
  // Coordinators lead base workspace ordering ahead of other roots; this is separate from personal device-local pins.
  const coordinator = (id: string): number =>
    Number(byId[id].summary.sessionProvenance === COORDINATOR_SESSION_PROVENANCE);
  roots.sort((left, right) => coordinator(right) - coordinator(left) || byCreation(left, right));
  for (const siblings of children.values()) siblings.sort(byCreation);
  const order: string[] = [];
  const visit = (id: string): void => {
    order.push(id);
    for (const child of children.get(id) ?? []) visit(child);
  };
  for (const root of roots) visit(root);
  return order;
}

/** True when two rail entries differ at most in `summary.updatedAt`, which the hub bumps on every settled message. */
export function sameRailEntry(left: SessionMeta | undefined, right: SessionMeta | undefined): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return (
    left.canInteract === right.canInteract &&
    left.attach === right.attach &&
    left.reason === right.reason &&
    left.replayed === right.replayed &&
    left.dropped === right.dropped &&
    summaryValueEqual({ ...left.summary, updatedAt: '' }, { ...right.summary, updatedAt: '' })
  );
}

/** `byId` compared the way the rail reads it: an `updatedAt`-only change is no change. */
export function sameRailEntries(left: Record<string, SessionMeta>, right: Record<string, SessionMeta>): boolean {
  if (left === right) return true;
  const ids = Object.keys(left);
  return ids.length === Object.keys(right).length && ids.every((id) => sameRailEntry(left[id], right[id]));
}

function mergeSummary(
  previous: SessionMeta | undefined,
  summary: SessionSummary,
  updateRequired: boolean,
  canInteract: boolean,
): SessionMeta {
  // A refusal stays sticky while the hub retries. Only a successful attach clears it.
  const sticky = previous?.attach === 'refused' && summary.attach === 'connecting';
  // HTTP still lists sessions after the socket stopped for good.
  const attach = updateRequired ? 'offline' : sticky ? 'refused' : summary.attach;
  const reason = updateRequired ? UPDATE_REQUIRED_REASON : sticky ? previous.reason : (summary.attachReason ?? '');
  const retainedSummary = previous && summaryValueEqual(previous.summary, summary) ? previous.summary : summary;
  if (
    previous &&
    retainedSummary === previous.summary &&
    attach === previous.attach &&
    reason === previous.reason &&
    canInteract === previous.canInteract
  )
    return previous;
  return {
    summary: retainedSummary,
    canInteract,
    attach,
    reason,
    replayed: previous?.replayed ?? 0,
    dropped: previous?.dropped ?? 0,
  };
}

function sameOrderInputs(left: SessionMeta | undefined, right: SessionMeta | undefined): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return (
    left.summary.createdAt === right.summary.createdAt &&
    left.summary.parentSessionId === right.summary.parentSessionId &&
    left.summary.workspaceId === right.summary.workspaceId &&
    left.summary.sessionProvenance === right.summary.sessionProvenance &&
    railHidden(left) === railHidden(right)
  );
}

function retainOrder(
  previousOrder: string[],
  previousById: Record<string, SessionMeta>,
  byId: Record<string, SessionMeta>,
): string[] {
  const nextKeys = Object.keys(byId);
  if (
    previousOrder.length > 0 &&
    Object.keys(previousById).length === nextKeys.length &&
    nextKeys.every((id) => sameOrderInputs(previousById[id], byId[id]))
  ) {
    return previousOrder;
  }
  const next = sortedOrder(byId);
  return previousOrder.length === next.length && previousOrder.every((id, index) => id === next[index])
    ? previousOrder
    : next;
}

function hostSummary(summary: SessionSummary, hostId?: string): SessionSummary {
  if (hostId === undefined) return summary;
  return {
    ...summary,
    id: qualifyHostId(hostId, summary.id),
    ...(summary.workspaceId === undefined ? {} : { workspaceId: qualifyHostId(hostId, summary.workspaceId) }),
    ...(summary.parentSessionId === undefined
      ? {}
      : { parentSessionId: qualifyHostId(hostId, summary.parentSessionId) }),
  };
}
function belongsToHost(key: string, hostId?: string): boolean {
  return splitHostId(key)?.hostId === hostId;
}
/** Bumps the host's identity-only auth owner epoch (called on watchHubAccess owner install/release). */
export function markHostAuthOwnerChanged(hostId?: string): void {
  const key = hostId ?? 'default';
  sessionsStore.setState((state) => {
    const epochs = state.hostAuthOwnerEpochs ?? {};
    return {
      ...state,
      hostAuthOwnerEpochs: { ...epochs, [key]: (epochs[key] ?? 0) + 1 },
    };
  });
}

/** A full caller-specific projection for one host. An absent right is never writable. */
export function applySessionInteractions(rights: Readonly<Record<string, boolean>>, hostId?: string): void {
  sessionsStore.setState((state) => {
    const previous = state.interactions ?? {};
    const interactions = Object.fromEntries([
      ...Object.entries(previous).filter(([id]) => !belongsToHost(id, hostId)),
      ...Object.entries(rights).filter(([id, value]) => belongsToHost(id, hostId) && typeof value === 'boolean'),
    ]);
    let changed =
      Object.keys(previous).length !== Object.keys(interactions).length ||
      Object.keys(interactions).some((id) => previous[id] !== interactions[id]);
    const byId = Object.fromEntries(
      Object.entries(state.byId).map(([id, meta]) => {
        const canInteract = interactions[id] === true;
        if (!belongsToHost(id, hostId) || meta.canInteract === canInteract) return [id, meta];
        changed = true;
        return [id, { ...meta, canInteract }];
      }),
    );
    return changed ? { ...state, interactions, byId } : state;
  });
}

function sameLifecycleSnapshot(
  left: HubLifecycleSnapshot | undefined,
  right: HubLifecycleSnapshot | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return (
    left.sessionId === right.sessionId &&
    left.state === right.state &&
    left.since === right.since &&
    left.attemptId === right.attemptId &&
    left.trigger === right.trigger &&
    left.reason === right.reason
  );
}

/** Replaces only this host's lifecycle projection. Empty clears stale startup state. */
export function applySessionLifecycleSnapshot(
  snapshots: Readonly<Record<string, HubLifecycleSnapshot>>,
  hostId?: string,
): void {
  sessionsStore.setState((state) => {
    const previous = state.lifecycle ?? {};
    const next = Object.fromEntries([
      ...Object.entries(previous).filter(([id]) => !belongsToHost(id, hostId)),
      ...Object.entries(snapshots).filter(([id, value]) => belongsToHost(id, hostId) && value.sessionId === id),
    ]);
    const nextKeys = Object.keys(next);
    if (
      Object.keys(previous).length === nextKeys.length &&
      nextKeys.every((id) => sameLifecycleSnapshot(previous[id], next[id]))
    ) {
      return state;
    }
    return { ...state, lifecycle: next };
  });
}

function applyAssistantSettingsToSummary(
  summary: SessionSummary,
  assistantSettings: Readonly<Record<string, HubAssistantSettingsEntry>> | undefined,
  authoritative: boolean,
): SessionSummary {
  const entry = assistantSettings?.[summary.id];
  if (entry !== undefined) {
    const { bot: _prevBot, botRevision: _prevBotRevision, ...rest } = summary;
    return {
      ...rest,
      ...(entry.bot === undefined ? {} : { bot: entry.bot }),
      ...(entry.botRevision === undefined ? {} : { botRevision: entry.botRevision }),
    };
  }
  if (!authoritative) return summary;
  if (summary.bot === undefined && summary.botRevision === undefined) return summary;
  const { bot: _prevBot, botRevision: _prevBotRevision, ...rest } = summary;
  return rest;
}

function sameAssistantSettingsEntry(
  left: HubAssistantSettingsEntry | undefined,
  right: HubAssistantSettingsEntry | undefined,
): boolean {
  if (left === right) return true;
  if (left === undefined || right === undefined) return false;
  return left.botRevision === right.botRevision && summaryValueEqual(left.bot, right.bot);
}

/** Replaces only this host's authorized assistant settings and re-projects matching session summaries. */
export function applySessionAssistantSettings(
  settings: Readonly<Record<string, HubAssistantSettingsEntry>>,
  hostId?: string,
): void {
  const hostKey = hostId ?? 'default';
  sessionsStore.setState((state) => {
    const previous = state.assistantSettings ?? {};
    const next = Object.fromEntries([
      ...Object.entries(previous).filter(([id]) => !belongsToHost(id, hostId)),
      ...Object.entries(settings).filter(([id, value]) => belongsToHost(id, hostId) && value !== undefined),
    ]);
    const nextKeys = Object.keys(next);
    const settingsChanged =
      Object.keys(previous).length !== nextKeys.length ||
      nextKeys.some((id) => !sameAssistantSettingsEntry(previous[id], next[id]));
    const hostChanged = state.assistantSettingsHosts?.[hostKey] !== true;
    const nextHosts = hostChanged ? { ...state.assistantSettingsHosts, [hostKey]: true } : state.assistantSettingsHosts;
    let byIdChanged = false;
    const byId = Object.fromEntries(
      Object.entries(state.byId).map(([id, meta]) => {
        if (!belongsToHost(id, hostId)) return [id, meta];
        const nextSummary = applyAssistantSettingsToSummary(meta.summary, next, true);
        if (summaryValueEqual(meta.summary, nextSummary)) return [id, meta];
        byIdChanged = true;
        return [id, { ...meta, summary: nextSummary }];
      }),
    );
    if (!settingsChanged && !hostChanged && !byIdChanged) return state;
    return {
      ...state,
      assistantSettings: next,
      assistantSettingsHosts: nextHosts,
      ...(byIdChanged ? { byId } : {}),
    };
  });
}

function needsUpdate(state: SessionsState, key: string): boolean {
  const hostId = splitHostId(key)?.hostId;
  return hostId === undefined ? state.updateRequired : state.updateRequiredHosts?.[hostId] === true;
}

export function applySessionsSnapshot(frame: Record<string, unknown>, hostId?: string): void {
  if (!Array.isArray(frame.sessions)) return;
  const hostKey = hostId ?? 'default';
  const summaries = frame.sessions
    .map(asSummary)
    .filter((summary): summary is SessionSummary => Boolean(summary))
    .map((summary) => hostSummary(summary, hostId));
  sessionsStore.setState((state) => {
    const authoritative = state.assistantSettingsHosts?.[hostKey] === true;
    const byId: Record<string, SessionMeta> = Object.fromEntries(
      Object.entries(state.byId).filter(([id]) => !belongsToHost(id, hostId)),
    );
    for (const summary of summaries)
      byId[summary.id] = mergeSummary(
        state.byId[summary.id],
        applyAssistantSettingsToSummary(summary, state.assistantSettings, authoritative),
        needsUpdate(state, summary.id),
        state.interactions?.[summary.id] === true,
      );
    if (
      state.hydrated &&
      Object.keys(state.byId).length === Object.keys(byId).length &&
      Object.keys(byId).every((id) => byId[id] === state.byId[id])
    )
      return state;
    return {
      ...state,
      byId,
      order: retainOrder(state.order, state.byId, byId),
      hydrated: true,
      hadSessions: state.hadSessions || Object.keys(byId).length > 0,
    };
  });
}

// Remember only a direct single-row transition. Weak keys avoid retaining previous
// snapshots; bulk writes, skipped transitions and auth changes use the full diff.
const singleChanges = new WeakMap<SessionsState['byId'], WeakMap<SessionsState['byId'], string>>();

function noteChange(state: SessionsState, byId: SessionsState['byId'], id: string): void {
  singleChanges.set(byId, new WeakMap([[state.byId, id]]));
}

/** Previously known sessions whose metadata or authorization owner changed. */
export function changedSessionIds(before: SessionsState, after: SessionsState): string[] {
  if (before.hostAuthOwnerEpochs === after.hostAuthOwnerEpochs) {
    if (before.byId === after.byId) return [];
    const id = singleChanges.get(after.byId)?.get(before.byId);
    if (id !== undefined) return before.byId[id] ? [id] : [];
  }
  return Object.keys(before.byId).filter((id) => {
    if (before.byId[id] !== after.byId[id]) return true;
    const host = splitHostId(id)?.hostId ?? 'default';
    return before.hostAuthOwnerEpochs?.[host] !== after.hostAuthOwnerEpochs?.[host];
  });
}

export function applySessionUpsert(frame: Record<string, unknown>, hostId?: string): void {
  const parsed = asSummary(frame.session);
  if (!parsed) return;
  const hostKey = hostId ?? 'default';
  const summary = hostSummary(parsed, hostId);
  sessionsStore.setState((state) => {
    const authoritative = state.assistantSettingsHosts?.[hostKey] === true;
    const meta = mergeSummary(
      state.byId[summary.id],
      applyAssistantSettingsToSummary(summary, state.assistantSettings, authoritative),
      needsUpdate(state, summary.id),
      state.interactions?.[summary.id] === true,
    );
    if (meta === state.byId[summary.id]) return state;
    const byId = { ...state.byId, [summary.id]: meta };
    noteChange(state, byId, summary.id);
    return { ...state, hadSessions: true, byId, order: retainOrder(state.order, state.byId, byId) };
  });
}
export function applySessionRemoved(frame: Record<string, unknown>, hostId?: string): void {
  if (typeof frame.sessionId !== 'string') return;
  const sessionId = hostId === undefined ? frame.sessionId : qualifyHostId(hostId, frame.sessionId);
  sessionsStore.setState((state) => {
    if (!(sessionId in state.byId)) return state;
    const byId = { ...state.byId };
    delete byId[sessionId];
    noteChange(state, byId, sessionId);
    return { ...state, byId, order: retainOrder(state.order, state.byId, byId) };
  });
}

/** Records what the hub replayed into this page when a subscription started. */
export function applySessionBacklog(sessionId: string, replayed: number, dropped: number): void {
  sessionsStore.setState((state) => {
    const meta = state.byId[sessionId];
    if (!meta) return state;
    if (meta.replayed === replayed && meta.dropped === dropped) return state;
    const byId = { ...state.byId, [sessionId]: { ...meta, replayed, dropped } };
    noteChange(state, byId, sessionId);
    return { ...state, byId };
  });
}

/**
 * The page socket died; every session is unreachable until it comes back.
 * Self-healing: the snapshot on reconnect restores the real states.
 */
export function markSocketClosed(hostId?: string): void {
  sessionsStore.setState((state) => {
    const byId: Record<string, SessionMeta> = {};
    for (const [id, meta] of Object.entries(state.byId)) {
      if (!belongsToHost(id, hostId)) {
        byId[id] = meta;
        continue;
      }
      byId[id] = {
        ...meta,
        attach: 'offline',
        reason: needsUpdate(state, id) ? UPDATE_REQUIRED_REASON : 'The cockpit lost its bridge.',
      };
    }
    return { ...state, byId };
  });
}

/**
 * The server needs newer client code; every session is unreachable until the
 * page reloads with it. Unlike a closed socket nothing here heals on its own,
 * so later session lists keep the same state and reason.
 */
export function markUpdateRequired(hostId?: string): void {
  sessionsStore.setState((state) => {
    const byId: Record<string, SessionMeta> = {};
    for (const [id, meta] of Object.entries(state.byId)) {
      byId[id] = belongsToHost(id, hostId) ? { ...meta, attach: 'offline', reason: UPDATE_REQUIRED_REASON } : meta;
    }
    return hostId === undefined
      ? { ...state, byId, updateRequired: true }
      : { ...state, byId, updateRequiredHosts: { ...state.updateRequiredHosts, [hostId]: true } };
  });
}

const APPEAR_TIMEOUT_MS = 15_000;

/**
 * Resolves once the session shows up in the rail, or false on timeout.
 *
 * A freshly created session exists on disk before its upsert reaches this
 * page; navigating to it too early trips the unknown-session fallback and
 * bounces the user back. Waiting here is what makes "create, then land on it"
 * one motion.
 */
export function waitForSession(sessionId: string, timeoutMs = APPEAR_TIMEOUT_MS): Promise<boolean> {
  if (sessionId in sessionsStore.state.byId) return Promise.resolve(true);
  return Effect.runPromise(
    Effect.callback<boolean>((resume) => {
      const subscription = sessionsStore.subscribe(() => {
        if (sessionId in sessionsStore.state.byId) resume(Effect.succeed(true));
      });
      return Effect.sync(() => subscription.unsubscribe());
    }).pipe(
      Effect.timeoutOption(Duration.millis(timeoutMs)),
      Effect.map((found) => found._tag === 'Some' && found.value),
    ),
  );
}

/**
 * Reads the focused session's rail entry, or null while nothing is focused. Like the rail, it
 * renders again only when more than `updatedAt` moved, which the hub bumps on unrelated pushes.
 */
export function useActiveSessionMeta(): SessionMeta | null {
  return useStore(
    sessionsStore,
    (state) => (state.activeId !== null ? (state.byId[state.activeId] ?? null) : null),
    (left, right) => sameRailEntry(left ?? undefined, right ?? undefined),
  );
}

/**
 * Every rail entry, rendering again only when more than `updatedAt` moved. A
 * reader that needs that field fresh, such as a recency sort, reads
 * `sessionsStore.state` while it renders.
 */
export function useRailEntries(): Record<string, SessionMeta> {
  return useStore(sessionsStore, (state) => state.byId, sameRailEntries);
}

/** One session's rail entry, rendering again only when more than `updatedAt` moved. */
export function useRailEntry(sessionId: string | null): SessionMeta | undefined {
  return useStore(sessionsStore, (state) => (sessionId === null ? undefined : state.byId[sessionId]), sameRailEntry);
}

/**
 * True once the hub has answered and reported no sessions at all.
 *
 * Several surfaces stand down on this, so the rule is named once rather than
 * spelled out at each of them. The hydration half is what keeps it honest: an
 * empty order before the first snapshot only means the hub has not answered
 * yet, and treating that as "no sessions" would flash an onboarding screen at
 * someone who has ten.
 */
export function noSessions(state: SessionsState): boolean {
  return state.hydrated && state.order.length === 0;
}

export function firstRun(state: SessionsState): boolean {
  return noSessions(state) && !state.hadSessions;
}

export function useNoSessions(): boolean {
  return useStore(sessionsStore, noSessions);
}

/**
 * Every session but `excludeId` on the same computer, in rail order and by that computer's own ids, as an `@session:`
 * mention offers it. The server reads a mention among its own sessions only, so another computer's are left out.
 */
export function mentionableSessions(
  state: SessionsState,
  workspaces: Readonly<Record<string, WorkspaceSummary>>,
  excludeId: string | null,
  now: number,
): MentionableSession[] {
  // An unqualified id is a session of the computer this page is attached to.
  const owned = (key: string) => splitHostId(key) ?? { hostId: defaultHostId(), localId: key };
  const host = excludeId === null ? defaultHostId() : owned(excludeId).hostId;
  return state.order.flatMap((id) => {
    const meta = state.byId[id];
    const owner = owned(id);
    if (id === excludeId || meta === undefined || owner.hostId !== host) return [];
    const { workspaceId } = meta.summary;
    const workspace = workspaceId === undefined ? undefined : workspaces[workspaceId];
    return [
      {
        id: owner.localId,
        name: meta.summary.name,
        ...(isAssistantSummary(meta.summary)
          ? { assistant: { name: assistantName(meta.summary), role: assistantRole(meta.summary) } }
          : {}),
        detail: railSessionStatus(meta, now).status,
        // Home and workspace-free sessions show no workspace, as on the rail.
        ...(workspace === undefined || workspace.kind === 'session' ? {} : { workspace: workspaceName(workspace) }),
        ...(workspaceId === undefined ? {} : { workspaceId }),
      },
    ];
  });
}

export function setActiveSession(sessionId: string | null, tabOwnerId: string | null = sessionId): void {
  sessionsStore.setState((state) =>
    state.activeId === sessionId && (state.tabOwnerId ?? state.activeId) === tabOwnerId
      ? state
      : { ...state, activeId: sessionId, tabOwnerId },
  );
}

export function beginSessionTransfer(sessionId: string): void {
  sessionsStore.setState((state) =>
    state.transferringToId === sessionId ? state : { ...state, transferringToId: sessionId },
  );
}

export function completeSessionTransfer(sessionId: string): void {
  sessionsStore.setState((state) =>
    state.transferringToId === sessionId ? { ...state, transferringToId: null } : state,
  );
}

export function activeSessionId(): string | null {
  return sessionsStore.state.activeId;
}

/**
 * Runs `run` once the session is attached and its protocol is bound, which only happens after its
 * page takes focus. Runs once, never retries, so an unacknowledged send cannot repeat; a session that
 * never gets ready in time skips it.
 */
export function whenSessionReady(sessionId: string, run: () => Promise<unknown> | void): Promise<void> {
  const isReady = () => {
    const meta = sessionsStore.state.byId[sessionId];
    return meta?.attach === 'attached' && !meta.summary.dormant && hasSessionProtocol(sessionId);
  };
  return Effect.runPromise(
    Effect.suspend(() => Effect.succeed(isReady())).pipe(
      Effect.repeat({
        schedule: Schedule.spaced(Duration.millis(READY_CHECK_MS)),
        until: (ready) => ready,
      }),
      Effect.timeoutOption(Duration.millis(READY_TIMEOUT_MS)),
      Effect.flatMap((found) =>
        found._tag === 'Some' && found.value
          ? Effect.tryPromise(async () => await run()).pipe(
              Effect.tapError((error) =>
                Effect.sync(() => recordBrowserError('unhandled_rejection', error.cause, sessionId)),
              ),
              Effect.ignore,
            )
          : Effect.void,
      ),
    ),
  );
}

export function resetSessions(): void {
  sessionsStore.setState(() => initialState);
}
