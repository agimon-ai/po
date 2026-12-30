import type { SessionLifecycle, SessionSwitchRef } from '@agimon-ai/po-core/sessionProtocol';
import type { ApiTransport } from '@agimon-ai/po-core/web';
import { inlineProfileIcon } from '@agimon-ai/po-web-components/text';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';

import { CONTEXT_ENTRY_TYPE, MODE_ENTRY_TYPE, HISTORY_REQUEST_TYPE } from '../../types/hub';
import {
  abortCommand,
  builtinCommandFrame,
  clearQueueCommand,
  dialogCancelled,
  dialogConfirmed,
  dialogValue,
  dismissSettingsSwitchCommand,
  enqueueAutomaticCommand,
  promoteQueuedCommand,
  removeQueuedCommand,
  resumeQueueCommand,
  getAvailableModelsCommand,
  getAvailableThinkingLevelsCommand,
  getCommandsCommand,
  getSessionStatsCommand,
  getStateCommand,
  newClientRequestId,
  promptCommand,
  steerCommand,
  type RpcImage,
  rewindCommand,
  setModelCommand,
  setSessionNameCommand,
  setThinkingLevelCommand,
  stopAllCommand,
} from '../lib/commands';
import { modeToggle, selectionAxes } from '../lib/composition';
import { dashboardLogger } from '../lib/dashboardLogger';
import { pluginModes } from '../lib/pluginRegistry';
import { selectEffectiveSettings } from '../lib/sessionLifecycleSelectors';
import {
  appendUserPrompt,
  applySelectionAnswer,
  clearDialog,
  foldDurableWindow,
  initialSessionState,
  observeJournalIdentity,
  prependHistory,
  reduceSession,
  reduceStreamingBurst,
  replaceQueuedEntries,
  type DurableWindowRecord,
  type ProfileIdentity,
  type QueuedEntry,
  type SessionState,
  type TimelineEntry,
  type UserEntry,
} from '../lib/sessionModel';
import { hasSessionProtocol } from '../lib/sessionProtocolCommands';
import { fetchTierModels, fetchPinnedModels, fetchSessionSelection, postModeAction } from '../lib/sessionSelectionApi';
import { settingClientFor, dropSettingClients, validWinners, type OptionAxis } from '../lib/settingClient';
import { sendFrame, sendFrameWithAck, sendHubFrame } from '../lib/transport';
import { traceStore } from '../lib/uiTrace';
import { pushInAppNotice } from './inAppNoticeStore';
import { activeSessionId, sessionsStore } from './sessionsStore';
import { setDockOpen, setDockTab } from './uiStore';

/**
 * One store per session, created on first touch.
 *
 * The heavyweight timeline state only exists for sessions this page has
 * subscribed to; the rail runs on hub summaries alone.
 */
const stores = new Map<string, Store<SessionState>>();
/** Only already-open session folds contribute. Never start a transcript subscription for a rail row. */
export const sessionPortraits = traceStore(
  'sessionPortraits',
  new Store<ReadonlyMap<string, ProfileIdentity>>(new Map()),
);

function publishPortrait(sessionId: string, identity?: ProfileIdentity): void {
  if (sessionPortraits.state.get(sessionId) === identity) return;
  const next = new Map(sessionPortraits.state);
  if (identity) next.set(sessionId, identity);
  else next.delete(sessionId);
  sessionPortraits.setState(() => next);
}

function trackPortrait(sessionId: string, store: Store<SessionState>): void {
  let previous = store.state;
  store.subscribe(() => {
    if (stores.get(sessionId) !== store) return;
    const state = store.state;
    const before = previous;
    previous = state;
    if (
      before.profileIdentity === state.profileIdentity &&
      before.statuses === state.statuses &&
      before.settingsSwitch === state.settingsSwitch &&
      before.settingClient === state.settingClient
    )
      return;
    const identity = state.profileIdentity;
    if (!identity || !inlineProfileIcon(identity.icon)) return publishPortrait(sessionId);
    // Match Session settings, including a pending profile change. A historical journal
    // marker alone is not evidence that its persona is still selected.
    const profile = selectionAxes(state.statuses).find((axis) => axis.name === 'profile')?.values ?? [];
    const selected = selectEffectiveSettings(state, {}, { profile }).values.profile?.[0];
    publishPortrait(sessionId, identity.profile === selected ? identity : undefined);
  });
}

type SelectionVersions = { selection: number; context: number; modes: number };
const selectionRequests = new Map<string, { before: SelectionVersions; promise: Promise<void> }>();
const selectionVersions = new Map<string, SelectionVersions>();
const SELECTION_STATUS_KEYS = new Set(['po-preset', 'po-domain', 'po-profile']);

/** Share reads started against the same live versions; newer reads and live parts still win. */
export function refreshSessionSelection(sessionId: string): Promise<void> {
  const versions = selectionVersions.get(sessionId) ?? { selection: 0, context: 0, modes: 0 };
  selectionVersions.set(sessionId, versions);
  const pending = selectionRequests.get(sessionId);
  if (
    pending?.before.selection === versions.selection &&
    pending.before.context === versions.context &&
    pending.before.modes === versions.modes
  )
    return pending.promise;
  const before = { ...versions };
  const promise = fetchSessionSelection(sessionId)
    .then((answer) => {
      if (selectionRequests.get(sessionId)?.promise !== promise) return;
      selectionRequests.delete(sessionId);
      if (before.selection !== versions.selection) {
        delete answer.preset;
        delete answer.domains;
        delete answer.profile;
      }
      if (before.context !== versions.context) delete answer.context;
      if (before.modes !== versions.modes) delete answer.modes;
      sessionStoreFor(sessionId).setState((state) => applySelectionAnswer(state, answer));
    })
    .finally(() => {
      if (selectionRequests.get(sessionId)?.promise === promise) selectionRequests.delete(sessionId);
    });
  selectionRequests.set(sessionId, { before, promise });
  return promise;
}

/**
 * Flips a mode through the modes API, not a `/mode` prompt, so the switch settles as soon as the
 * action does. The answer supersedes any older read; a failure shows as a session error.
 */
export async function invokeModeAction(
  modeId: string,
  action: string,
  sessionId: string | null = activeSessionId(),
  request?: ApiTransport,
): Promise<void> {
  if (sessionId === null) return;
  try {
    const projection = await postModeAction(sessionId, modeId, action, request);
    const versions = selectionVersions.get(sessionId) ?? { selection: 0, context: 0, modes: 0 };
    versions.modes++;
    selectionVersions.set(sessionId, versions);
    sessionStoreFor(sessionId).setState((state) =>
      state.modes !== null && state.modes.revision > projection.revision ? state : { ...state, modes: projection },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sessionStoreFor(sessionId).setState((state) => reduceSession(state, { type: 'error', message }));
  }
}

/**
 * Lets a mode's own package turn it on from this window, then shows its activity.
 * False when the package leaves it to the server, or could not start it here.
 */
export async function activateInWindow(modeId: string, sessionId: string): Promise<boolean> {
  const source = pluginModes().find((mode) => (mode.modeId ?? mode.name) === modeId);
  if (!source?.activate) return false;
  try {
    if (!(await source.activate(sessionId))) return false;
  } catch (error) {
    dashboardLogger.warn('Mode activation in this window failed:', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return false;
  }
  setDockOpen(true);
  setDockTab(sessionId, 'activity');
  return true;
}

/**
 * Flips a mode the way its switch would: through the modes API when the catalog offers an
 * input-free toggle, else through `/mode <id>`, which asks for what the action still needs.
 */
export async function toggleMode(
  modeId: string,
  sessionId: string | null = activeSessionId(),
  request?: ApiTransport,
): Promise<void> {
  if (sessionId === null) return;
  const record = sessionStoreFor(sessionId).state.modes?.modes.find(({ id }) => id === modeId);
  const action = record === undefined ? undefined : modeToggle(record);
  if (action === undefined) return runCommand(`/mode ${modeId}`, sessionId);
  await invokeModeAction(modeId, action, sessionId, request);
}

export function setHasNewerHistory(sessionId: string, value: boolean): void {
  sessionStoreFor(sessionId).setState((state) =>
    state.hasNewerHistory === value ? state : { ...state, hasNewerHistory: value },
  );
}
/** Sessions whose visible transcript is currently supplied by Pi's protocol. */
const protocolTranscripts = new Set<string>();
/** Projection keys changed after a subscription snapshot was requested. */
const replayGuards = new Map<string, { statuses: Set<string>; widgets: Set<string> }>();
const PROTOCOL_ENTRY_KINDS = new Set<TimelineEntry['kind']>(['user', 'assistant', 'tool']);
/** Read-only stand-in while no session is focused, so hooks stay unconditional. */
const detachedStore = new Store<SessionState>(initialSessionState);
/** Sessions a live transcript stream currently feeds; any other store may hold stale facts. */
export const streamedSessions = traceStore('streamedSessions', new Store<ReadonlySet<string>>(new Set<string>()));

export function setSessionStreamed(sessionId: string, streamed: boolean): void {
  if (streamedSessions.state.has(sessionId) === streamed) return;
  streamedSessions.setState((state) => {
    const next = new Set(state);
    if (streamed) next.add(sessionId);
    else next.delete(sessionId);
    return next;
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export const MAX_UNHELD_SESSION_STORES = 8;

export function sessionStoreFor(sessionId: string | null): Store<SessionState> {
  if (sessionId === null) return detachedStore;
  const existing = stores.get(sessionId);
  if (existing) {
    stores.delete(sessionId);
    stores.set(sessionId, existing);
    return existing;
  }
  const created = traceStore('session', new Store<SessionState>(initialSessionState));
  stores.set(sessionId, created);
  trackPortrait(sessionId, created);
  return created;
}

/** Reads the focused session's state; components stay on the useStore idiom. */
export function useActiveSession<T>(selector: (state: SessionState) => T): T {
  const activeId = useStore(sessionsStore, (state) => state.activeId);
  return useStore(sessionStoreFor(activeId), selector);
}

function projectionKey(frame: Record<string, unknown>): { kind: 'status' | 'widget'; key: string } | undefined {
  const projected = frame.type === 'replay' && isRecord(frame.frame) ? frame.frame : frame;
  if (projected.type !== 'extension_ui_request') return undefined;
  if (typeof projected.statusKey === 'string' && projected.method === 'setStatus') {
    return { kind: 'status', key: projected.statusKey };
  }
  if (typeof projected.widgetKey === 'string' && projected.method === 'setWidget') {
    return { kind: 'widget', key: projected.widgetKey };
  }
  return undefined;
}

// Keep ordered deltas through one display tick. Reduce against the current
// store so concurrent queue changes survive. A rebuild invalidates old ticks.
interface PendingTail {
  frames: Record<string, unknown>[];
  flush: () => void;
}
const pendingTails = new Map<string, PendingTail>();

function stageTail(sessionId: string, frame: Record<string, unknown>, schedule: (flush: () => void) => void): void {
  const pending = pendingTails.get(sessionId);
  if (pending) {
    pending.frames.push(frame);
    return;
  }
  const store = sessionStoreFor(sessionId);
  const update: PendingTail = {
    frames: [frame],
    flush() {
      if (pendingTails.get(sessionId) !== update) return;
      pendingTails.delete(sessionId);
      store.setState((state) => reduceStreamingBurst(state, update.frames));
    },
  };
  pendingTails.set(sessionId, update);
  schedule(update.flush);
}

/** Presentation frames from the Pi protocol, or from bounded replay when replay is true. */
export function applySessionFrame(
  sessionId: string,
  frame: Record<string, unknown>,
  options: { replay?: boolean; source?: 'hub'; scheduleTail?: (flush: () => void) => void } = {},
): void {
  if (!options.replay) {
    const versions = selectionVersions.get(sessionId) ?? { selection: 0, context: 0, modes: 0 };
    selectionVersions.set(sessionId, versions);
    if (
      frame.type === 'extension_ui_request' &&
      frame.method === 'setStatus' &&
      SELECTION_STATUS_KEYS.has(String(frame.statusKey))
    )
      versions.selection++;
    if (frame.type === 'entry_appended' && isRecord(frame.entry) && frame.entry.type === 'custom') {
      if (frame.entry.customType === CONTEXT_ENTRY_TYPE) {
        versions.context++;
        versions.selection++;
      }
      if (frame.entry.customType === MODE_ENTRY_TYPE) versions.modes++;
    }
  }
  const projection = projectionKey(frame);
  const guard = replayGuards.get(sessionId);
  if (projection !== undefined && guard !== undefined) {
    const keys = projection.kind === 'status' ? guard.statuses : guard.widgets;
    if (options.replay && keys.has(projection.key)) return;
    if (!options.replay) keys.add(projection.key);
  }
  // The presentation stream owns live and replay projection until the typed session
  // service publishes a snapshot. Once it does, only Po-specific frames reduce here.
  const transcriptFromProtocol =
    protocolTranscripts.has(sessionId) || (options.source === 'hub' && hasReadyHistoryReader(sessionId));
  if (options.scheduleTail && !options.replay && !transcriptFromProtocol && frame.type === 'message_update') {
    stageTail(sessionId, frame, options.scheduleTail);
    return;
  }
  pendingTails.get(sessionId)?.flush();
  // A paged reader bounds the window by its byte budget and refolds it, so live frames are never clipped here.
  sessionStoreFor(sessionId).setState((state) => reduceSession(state, frame, { transcriptFromProtocol }));
}

/** Lets the presentation stream resume transcript ownership after a typed service failure. */
export function releaseProtocolTranscript(sessionId: string): void {
  protocolTranscripts.delete(sessionId);
}

/** A thread has no protocol session, so its journal remains its authoritative transcript. */
export function applyThreadFrame(threadKey: string, frame: Record<string, unknown>): void {
  sessionStoreFor(threadKey).setState((state) => reduceSession(state, frame));
}

/**
 * One session's paging state: how far back the page has read, and whether a
 * request is already in flight. Kept beside the timeline rather than inside it
 * because it describes the reading, not the session.
 */
interface HistoryState {
  cursor: string | null;
  hasMore: boolean;
  loading: boolean;
  /** Pages taken so far; also what keeps prepended entry ids unique. */
  pages: number;
  /** Structured edges a paged reader publishes; absent for the legacy hub history path. */
  older?: HistoryEdgeState;
  newer?: HistoryEdgeState;
  /** A paged reader holds a window it can page from, live or dormant. */
  canPage?: boolean;
  /** The oldest loaded run started before the owning prompt could be found. */
  turnHeadMissing?: boolean;
  /** Live activity arrived while the reader was viewing an older window. */
  newerActivityWhileDetached?: boolean;
  /** Cut activity runs by group id, with their on-demand hydration state. */
  activityRuns?: Readonly<Record<string, ActivityRunState>>;
}

/** One paging edge of a session transcript window. */
export interface HistoryEdgeState {
  readonly hasMore: boolean;
  readonly loading: boolean;
  /** The last failure on this edge, cleared by a retry or a later success. */
  readonly error: string | null;
  /** The failure looked like lost connectivity; the edge retries itself on reconnect. */
  readonly offline: boolean;
}

/** A cut activity run whose omitted middle is read on demand by its signed group cursor. */
export interface ActivityRunState {
  readonly groupCursor: string | null;
  readonly omittedCalls: number;
  readonly ordinalBase: 'start' | 'unknown';
  readonly totals?: {
    readonly calls: number;
    readonly failed: number;
    readonly names: readonly string[];
    readonly complete: boolean;
  };
  readonly loading: boolean;
  readonly error: string | null;
}

export type PagedHistoryState = Pick<
  HistoryState,
  'older' | 'newer' | 'canPage' | 'turnHeadMissing' | 'newerActivityWhileDetached' | 'activityRuns'
>;

const NO_EDGE: HistoryEdgeState = {
  hasMore: false,
  loading: false,
  error: null,
  offline: false,
};

interface HistoryReaderBinding {
  read: (direction: 'older' | 'newer' | 'latest') => boolean;
  ready: () => boolean;
  activityRun?: (groupCursor: string) => boolean;
  retry?: (direction: 'older' | 'newer') => boolean;
}

const history = new Map<string, HistoryState>();
const historyReaders = new Map<string, HistoryReaderBinding>();

function hasReadyHistoryReader(sessionId: string): boolean {
  return historyReaders.get(sessionId)?.ready() === true;
}

export function bindHistoryReader(
  sessionId: string,
  reader: (direction: 'older' | 'newer' | 'latest') => boolean,
  ready: () => boolean = () => false,
  extras: Pick<HistoryReaderBinding, 'activityRun' | 'retry'> = {},
): () => void {
  const binding: HistoryReaderBinding = { read: reader, ready, ...extras };
  historyReaders.set(sessionId, binding);
  return () => {
    if (historyReaders.get(sessionId) === binding) historyReaders.delete(sessionId);
  };
}

export function requestNewerHistory(sessionId: string | null): boolean {
  return sessionId !== null && (historyReaders.get(sessionId)?.read('newer') ?? false);
}

export function requestLatestHistory(sessionId: string | null): boolean {
  return sessionId !== null && (historyReaders.get(sessionId)?.read('latest') ?? false);
}
export const historyStore = traceStore('sessionHistory', new Store<Record<string, HistoryState>>({}));
const NO_HISTORY: HistoryState = { cursor: null, hasMore: true, loading: false, pages: 0 };

function historyFor(sessionId: string): HistoryState {
  return history.get(sessionId) ?? NO_HISTORY;
}

function setHistory(sessionId: string, next: HistoryState): void {
  history.set(sessionId, next);
  historyStore.setState((state) => ({ ...state, [sessionId]: next }));
}

export function setPagedOlderHistory(sessionId: string, next: { hasMore: boolean; loading: boolean }): void {
  const current = history.get(sessionId);
  if (current && current.hasMore === next.hasMore && current.loading === next.loading) return;
  setHistory(sessionId, {
    cursor: current?.cursor ?? null,
    pages: current?.pages ?? 0,
    hasMore: next.hasMore,
    loading: next.loading,
  });
}

function sameEdge(a: HistoryEdgeState | undefined, b: HistoryEdgeState | undefined): boolean {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a.hasMore === b.hasMore &&
      a.loading === b.loading &&
      a.error === b.error &&
      a.offline === b.offline)
  );
}

/** Publishes a paged reader's structured edges; the legacy older `hasMore`/`loading` mirror its older edge. */
export function setPagedHistory(sessionId: string, next: PagedHistoryState): void {
  const current = history.get(sessionId);
  const older = next.older ?? NO_EDGE;
  if (
    current &&
    sameEdge(current.older, older) &&
    sameEdge(current.newer, next.newer) &&
    current.canPage === next.canPage &&
    current.turnHeadMissing === next.turnHeadMissing &&
    current.newerActivityWhileDetached === next.newerActivityWhileDetached &&
    current.activityRuns === next.activityRuns
  )
    return;
  setHistory(sessionId, {
    cursor: current?.cursor ?? null,
    pages: current?.pages ?? 0,
    ...next,
    older,
    hasMore: older.hasMore,
    loading: older.loading,
  });
}

/** One edge of a session's paged transcript window. */
export function historyEdge(sessionId: string | null, direction: 'older' | 'newer'): HistoryEdgeState {
  return (sessionId === null ? undefined : historyStore.state[sessionId]?.[direction]) ?? NO_EDGE;
}

/** One edge of a session's paged transcript window: more to read, loading, failed, or waiting on reconnect. */
export function useHistoryEdge(sessionId: string | null, direction: 'older' | 'newer'): HistoryEdgeState {
  return useStore(historyStore, (state) => (sessionId === null ? undefined : state[sessionId]?.[direction]) ?? NO_EDGE);
}

/** Whether a paged reader (live, watched, or dormant) can page this session's transcript. */
export function useCanPageHistory(sessionId: string | null): boolean {
  return useStore(historyStore, (state) => (sessionId === null ? false : state[sessionId]?.canPage === true));
}

/** Whether the oldest loaded run started before its owning prompt could be found ("Started earlier"). */
export function useTurnHeadMissing(sessionId: string | null): boolean {
  return useStore(historyStore, (state) => (sessionId === null ? false : state[sessionId]?.turnHeadMissing === true));
}

/** Whether live activity arrived while the reader was viewing an older window. */
export function useNewerActivityWhileDetached(sessionId: string | null): boolean {
  return useStore(historyStore, (state) =>
    sessionId === null ? false : state[sessionId]?.newerActivityWhileDetached === true,
  );
}

/** A cut activity run's gap and hydration state, by its activity group id. */
export function useActivityRun(sessionId: string | null, groupId: string | undefined): ActivityRunState | undefined {
  return useStore(historyStore, (state) =>
    sessionId === null || groupId === undefined ? undefined : state[sessionId]?.activityRuns?.[groupId],
  );
}

/** Reads the omitted middle of a cut activity run by its signed group cursor. False when nothing was started. */
export function requestActivityRun(sessionId: string | null, groupCursor: string): boolean {
  return sessionId !== null && (historyReaders.get(sessionId)?.activityRun?.(groupCursor) ?? false);
}

/** Retries a failed or offline paging edge. False when the edge has nothing to retry. */
export function retryHistory(sessionId: string | null, direction: 'older' | 'newer'): boolean {
  return sessionId !== null && (historyReaders.get(sessionId)?.retry?.(direction) ?? false);
}

export function clearPagedOlderHistory(sessionId: string): void {
  if (!history.has(sessionId) && !(sessionId in historyStore.state)) return;
  history.delete(sessionId);
  historyStore.setState((state) => {
    if (!(sessionId in state)) return state;
    const { [sessionId]: _dropped, ...rest } = state;
    return rest;
  });
}

/** Whether more transcript exists above what this session's page holds. */
export function hasOlderHistory(sessionId: string | null): boolean {
  return sessionId === null ? false : historyStore.state[sessionId]?.hasMore === true;
}

/** Whether older transcript history is currently loading for this session. */
export function isLoadingOlderHistory(sessionId: string | null): boolean {
  return sessionId === null ? false : historyStore.state[sessionId]?.loading === true;
}

/** Whether more transcript exists above what this session's page holds. */
export function useHasOlderHistory(sessionId: string | null): boolean {
  return useStore(historyStore, (state) => (sessionId === null ? false : state[sessionId]?.hasMore === true));
}

/** Whether older transcript history is currently loading for this session. */
export function useLoadingOlderHistory(sessionId: string | null): boolean {
  return useStore(historyStore, (state) => (sessionId === null ? false : state[sessionId]?.loading === true));
}

/**
 * Asks the hub for the window above what this page holds.
 *
 * One request at a time: a reader flicking upwards would otherwise ask for the
 * same window repeatedly before the first answer lands, and every copy would
 * be prepended.
 */
export function requestOlderHistory(sessionId: string | null): boolean {
  if (sessionId === null) return false;
  const reader = historyReaders.get(sessionId);
  if (reader) return reader.read('older');
  const current = historyFor(sessionId);
  if (current.loading || !current.hasMore) return false;
  setHistory(sessionId, { ...current, loading: true });
  sendHubFrame({
    type: HISTORY_REQUEST_TYPE,
    sessionId,
    ...(current.cursor === null ? {} : { before: current.cursor }),
  });
  return true;
}

/** Folds one answered window above the timeline and records how far back it reached. */
export function applyHistoryPage(sessionId: string, frames: Record<string, unknown>[], next: HistoryPage): void {
  const current = historyFor(sessionId);
  const pages = current.pages + 1;
  sessionStoreFor(sessionId).setState((state) => prependHistory(state, frames, pages));
  setHistory(sessionId, { cursor: next.cursor, hasMore: next.hasMore, loading: false, pages });
}

export interface HistoryPage {
  cursor: string | null;
  hasMore: boolean;
}

/** The oldest entry the page holds, which is where the next window ends. */
export function seedHistoryCursor(sessionId: string, cursor: string | null): void {
  setHistory(sessionId, { ...NO_HISTORY, cursor });
}

/** Keeps Po-only and optimistic entries beside the protocol items that preceded them. */
function mergeProtocolEntries(
  previous: TimelineEntry[],
  protocol: TimelineEntry[],
  pendingUserIds: ReadonlySet<string>,
  reconciledUserIds: ReadonlySet<string>,
): TimelineEntry[] {
  const localByAnchor = new Map<string | null, TimelineEntry[]>();
  let anchor: string | null = null;
  for (const entry of previous) {
    const protocolOwned =
      (PROTOCOL_ENTRY_KINDS.has(entry.kind) || reconciledUserIds.has(entry.id)) && !pendingUserIds.has(entry.id);
    if (protocolOwned) {
      anchor = entry.id;
      continue;
    }
    const local = localByAnchor.get(anchor) ?? [];
    local.push(entry);
    localByAnchor.set(anchor, local);
  }

  // Entries folded before any protocol item (a page load replays notifications before the
  // snapshot lands) have no anchor. Those with a time go where it says, not all at the top.
  const unanchored = localByAnchor.get(null) ?? [];
  const merged = unanchored.filter((entry) => entry.timestamp === undefined);
  const used = new Set<string | null>([null]);
  for (const entry of protocol) {
    merged.push(entry, ...(localByAnchor.get(entry.id) ?? []));
    used.add(entry.id);
  }
  for (const [entryAnchor, local] of localByAnchor) {
    if (!used.has(entryAnchor)) merged.push(...local);
  }
  for (const entry of unanchored) {
    if (entry.timestamp === undefined) continue;
    const index = merged.findIndex((other) => other.timestamp !== undefined && other.timestamp > entry.timestamp!);
    if (index === -1) merged.push(entry);
    else merged.splice(index, 0, entry);
  }
  return merged;
}

/**
 * Replaces protocol-owned transcript items with the authoritative snapshot.
 *
 * Local echoes disappear when the protocol publishes them. Po-only entries,
 * such as notices, queued messages, and run dividers, retain their place beside
 * the protocol item that preceded them.
 */
export function applyProtocolTranscript(sessionId: string, entries: TimelineEntry[], streaming: boolean): void {
  pendingTails.delete(sessionId);
  protocolTranscripts.add(sessionId);
  sessionStoreFor(sessionId).setState((state) => {
    const pendingUserEntries = [...state.pendingUserEntries];
    const pendingUserIdsBeforeReconciliation = new Set(pendingUserEntries.map((pending) => pending.id));
    const knownProtocolIds = new Set(
      state.entries
        .filter((entry) => PROTOCOL_ENTRY_KINDS.has(entry.kind) && !pendingUserIdsBeforeReconciliation.has(entry.id))
        .map((entry) => entry.id),
    );
    const protocolUserEntryIds = { ...state.protocolUserEntryIds };
    const previousBySource = new Map(state.entries.map((entry) => [entry.sourceEntryId ?? entry.id, entry]));
    const normalizedEntries = entries.map((entry) => {
      const sourceEntryId = entry.sourceEntryId ?? entry.id;
      const previous = previousBySource.get(sourceEntryId);
      const turnId = entry.turnId ?? previous?.turnId ?? state.transcriptTurnIds[sourceEntryId];
      let resolvedEntry = {
        ...entry,
        ...(entry.sourceEntryId !== undefined ? { sourceEntryId } : {}),
        ...(entry.sourceEntryIds === undefined && previous?.sourceEntryIds
          ? { sourceEntryIds: previous.sourceEntryIds }
          : {}),
        ...(turnId ? { turnId } : {}),
      };
      if (resolvedEntry.kind === 'assistant' && resolvedEntry.identity === undefined) {
        const recorded = state.transcriptIdentities[sourceEntryId];
        if (recorded !== undefined) {
          if (recorded.kind === 'default') resolvedEntry = { ...resolvedEntry, identity: null };
          else if (recorded.kind === 'profile') resolvedEntry = { ...resolvedEntry, identity: recorded.identity };
        } else if (previous?.kind === 'assistant' && previous.identity !== undefined) {
          resolvedEntry = { ...resolvedEntry, identity: previous.identity };
        } else {
          const provisional = observeJournalIdentity(state);
          if (provisional.kind === 'default') resolvedEntry = { ...resolvedEntry, identity: null };
          else if (provisional.kind === 'profile') resolvedEntry = { ...resolvedEntry, identity: provisional.identity };
        }
      }
      return resolvedEntry;
    });
    // Claimed prompts are remembered rather than dropped: the journal reports
    // the same message on its own channel, and that copy has to fold into this
    // entry instead of arriving as a new one.
    const reconciledUserEntries = [...state.reconciledUserEntries];

    // Work backwards so repeated text binds to the newest matching prompt. The
    // local id keeps React from mounting the same message again when Pi publishes
    // its authoritative transcript copy at the end of a run.
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (entry?.kind !== 'user') continue;
      const localId = protocolUserEntryIds[entry.id];
      if (localId !== undefined) {
        normalizedEntries[index] = {
          ...normalizedEntries[index]!,
          sourceEntryId: entry.sourceEntryId ?? entry.id,
          id: localId,
        };
        continue;
      }
      if (knownProtocolIds.has(entry.id)) continue;
      const pendingIndex = pendingUserEntries.findLastIndex((pending) => pending.text === entry.text);
      if (pendingIndex === -1) continue;
      const [pending] = pendingUserEntries.splice(pendingIndex, 1);
      if (pending === undefined) continue;
      protocolUserEntryIds[entry.id] = pending.id;
      reconciledUserEntries.push(pending);
      normalizedEntries[index] = {
        ...normalizedEntries[index]!,
        sourceEntryId: entry.sourceEntryId ?? entry.id,
        id: pending.id,
      };
    }

    const pendingUserIds = new Set(pendingUserEntries.map((pending) => pending.id));
    const reconciledUserIds = new Set(Object.values(protocolUserEntryIds));
    return {
      ...state,
      entries: mergeProtocolEntries(state.entries, normalizedEntries, pendingUserIds, reconciledUserIds),
      streaming: state.lifecycle === null ? streaming : state.lifecycle.operation !== null,
      settled: state.lifecycle === null ? !streaming : state.lifecycle.operation === null,
      pendingUserEntries,
      reconciledUserEntries,
      protocolUserEntryIds,
    };
  });
}

function protocolQueueMatches(state: SessionState, queue: readonly QueuedEntry[]): boolean {
  const current = state.entries.filter((entry): entry is QueuedEntry => entry.kind === 'queued');
  return queueEntriesMatch(current, queue);
}

function queueEntriesMatch(
  current: readonly Omit<QueuedEntry, 'kind'>[],
  queue: readonly Omit<QueuedEntry, 'kind'>[],
): boolean {
  return (
    current.length === queue.length &&
    current.every((entry, index) => {
      const next = queue[index];
      if (
        next === undefined ||
        entry.id !== next.id ||
        entry.text !== next.text ||
        entry.delivery !== next.delivery ||
        entry.scheduling !== next.scheduling ||
        entry.settingsMismatch !== next.settingsMismatch ||
        JSON.stringify(entry.displayedRevisions) !== JSON.stringify(next.displayedRevisions) ||
        entry.disposition !== next.disposition
      )
        return false;
      const images = entry.images ?? [];
      const nextImages = next.images ?? [];
      return (
        images.length === nextImages.length &&
        images.every((image, imageIndex) => {
          const nextImage = nextImages[imageIndex];
          return nextImage !== undefined && image.data === nextImage.data && image.mimeType === nextImage.mimeType;
        })
      );
    })
  );
}

function reduceSessionLifecycle(state: SessionState, lifecycle: SessionLifecycle, newBinding = false): SessionState {
  const current = state.lifecycle;
  if (!newBinding && current !== null && lifecycle.revision < current.revision) return state;
  const queue: QueuedEntry[] = lifecycle.queue.map(
    ({ id, text, images, delivery, scheduling, disposition, settingsMismatch, displayedRevisions }) => ({
      ...(settingsMismatch ? { settingsMismatch } : {}),
      ...(displayedRevisions ? { displayedRevisions } : {}),
      kind: 'queued',
      id,
      text,
      delivery,
      scheduling,
      disposition,
      ...(images === undefined ? {} : { images: images.map(({ data, mimeType }) => ({ data, mimeType })) }),
    }),
  );
  const streaming = lifecycle.operation !== null;
  const queueMatches = protocolQueueMatches(state, queue);
  const pendingSteers = steerEntries(state, lifecycle.steers ?? []);
  if (
    !newBinding &&
    current !== null &&
    current.revision === lifecycle.revision &&
    current.settlementHook === lifecycle.settlementHook &&
    current.holdReason === lifecycle.holdReason &&
    current.heldMessageCount === lifecycle.heldMessageCount &&
    current.paused === lifecycle.paused &&
    current.operation?.id === lifecycle.operation?.id &&
    current.operation?.kind === lifecycle.operation?.kind &&
    current.operation?.status === lifecycle.operation?.status &&
    queueEntriesMatch(current.queue, queue) &&
    queueMatches &&
    pendingSteers === state.pendingSteers &&
    state.streaming === streaming &&
    state.settled === !streaming &&
    (state.agent === null || state.agent.isStreaming === streaming)
  )
    return state;
  const updated = queueMatches ? state : replaceQueuedEntries(state, queue);
  return {
    ...updated,
    lifecycle,
    pendingSteers,
    streaming,
    settled: !streaming,
    ...(state.agent === null || state.agent.isStreaming === streaming
      ? {}
      : { agent: { ...state.agent, isStreaming: streaming } }),
  };
}

/** Applies execution and retained-input state from the server, never from replayed history. */
export function applySessionLifecycle(sessionId: string, lifecycle: SessionLifecycle, newBinding = false): void {
  sessionStoreFor(sessionId).setState((state) => reduceSessionLifecycle(state, lifecycle, newBinding));
}

export interface CommitDurableWindowInput {
  readonly contextEntries: readonly unknown[];
  readonly records: readonly DurableWindowRecord[];
  readonly projections: readonly Record<string, unknown>[];
  readonly liveFrames: readonly Record<string, unknown>[];
  readonly atLatest: boolean;
  readonly liveToolIds?: ReadonlySet<string>;
  readonly compacting: boolean;
  readonly lifecycle?: SessionLifecycle;
  readonly agentRunning?: boolean;
}

/**
 * Commits an entire retained durable transcript window in a single linear fold and a single store publication,
 * preserving session facts and reusing unchanged TimelineEntry references.
 */
export function commitDurableWindow(sessionId: string, input: CommitDurableWindowInput): void {
  pendingTails.delete(sessionId);
  selectionRequests.delete(sessionId);
  selectionVersions.delete(sessionId);
  protocolTranscripts.delete(sessionId);
  const guard = replayGuards.get(sessionId);
  const filteredProjections =
    guard === undefined
      ? input.projections
      : input.projections.filter((frame) => {
          const projection = projectionKey(frame);
          if (projection === undefined) return true;
          const keys = projection.kind === 'status' ? guard.statuses : guard.widgets;
          return !keys.has(projection.key);
        });
  sessionStoreFor(sessionId).setState((state) => {
    const preservedStatuses = Object.fromEntries(
      Object.entries(state.statuses).filter(([key]) => SELECTION_STATUS_KEYS.has(key) || guard?.statuses.has(key)),
    );
    const preservedWidgets = guard === undefined ? [] : state.widgets.filter((key) => guard.widgets.has(key));
    const baseState: SessionState = {
      ...initialSessionState,
      agent: state.agent,
      settingClient: state.settingClient,
      settingsSwitch: state.settingsSwitch,
      compacting: input.compacting,
      lifecycle: state.lifecycle,
      pendingSteers: state.pendingSteers,
      placedSteers: state.placedSteers,
      stats: state.stats,
      commands: state.commands,
      models: state.models,
      pinnedModels: state.pinnedModels,
      tierModels: state.tierModels,
      thinkingLevels: state.thinkingLevels,
      context: state.context,
      modes: state.modes,
      statuses: preservedStatuses,
      widgets: preservedWidgets,
      hasNewerHistory: !input.atLatest,
    };
    let next = foldDurableWindow({
      baseState,
      previousEntries: state.entries,
      contextEntries: input.contextEntries,
      records: input.records,
      projections: filteredProjections,
      liveFrames: input.liveFrames,
      atLatest: input.atLatest,
      liveToolIds: input.liveToolIds,
    });
    if (input.lifecycle) {
      next = reduceSessionLifecycle(next, input.lifecycle, true);
    } else if (input.agentRunning) {
      next = reduceSession(next, { type: 'agent_start' });
    }
    return next.hasNewerHistory === !input.atLatest ? next : { ...next, hasNewerHistory: !input.atLatest };
  });
  history.delete(sessionId);
}

/**
 * The lifecycle's in-flight steers as user rows, skipping any whose entry already landed. Unchanged rows keep
 * their object, and an unchanged list returns the current one, so renders and native row caches stay put.
 */
function steerEntries(state: SessionState, steers: NonNullable<SessionLifecycle['steers']>): readonly UserEntry[] {
  const next = steers
    .filter((steer) => !state.placedSteers.includes(steer.id))
    .map(({ id, text, images, sender }): UserEntry => {
      const current = state.pendingSteers.find((entry) => entry.id === `steer:${id}`);
      const userImages = images?.map(({ data, mimeType }) => ({ data, mimeType }));
      if (
        current &&
        current.text === text &&
        current.sender?.id === sender?.id &&
        current.sender?.name === sender?.name &&
        JSON.stringify(current.images) === JSON.stringify(userImages)
      )
        return current;
      return {
        kind: 'user',
        id: `steer:${id}`,
        text,
        pending: true,
        ...(userImages?.length ? { images: userImages } : {}),
        ...(sender ? { sender } : {}),
      };
    });
  return next.length === state.pendingSteers.length &&
    next.every((entry, index) => entry === state.pendingSteers[index])
    ? state.pendingSteers
    : next;
}

/** Updates whether the session is currently compacting, projected from authoritative live phase. */
export function setSessionCompacting(sessionId: string, compacting: boolean): void {
  sessionStoreFor(sessionId).setState((state) => (state.compacting === compacting ? state : { ...state, compacting }));
}

/** Replaces composer queue rows with the protocol server's authoritative queue. */
export function applyProtocolQueue(sessionId: string, queue: readonly QueuedEntry[]): void {
  sessionStoreFor(sessionId).setState((state) =>
    protocolQueueMatches(state, queue) ? state : replaceQueuedEntries(state, queue),
  );
}
/** Marks the start of a subscription replay, so live projections beat an older snapshot. */
export function beginSessionReplay(sessionId: string): void {
  replayGuards.set(sessionId, { statuses: new Set(), widgets: new Set() });
}

export function endSessionReplay(sessionId: string): void {
  replayGuards.delete(sessionId);
}

export function resetSessionStore(sessionId: string, options: { source?: 'hub' } = {}): void {
  pendingTails.delete(sessionId);
  selectionRequests.delete(sessionId);
  selectionVersions.delete(sessionId);
  const guard = replayGuards.get(sessionId);
  const preservePages = options.source === 'hub' && hasReadyHistoryReader(sessionId);
  sessionStoreFor(sessionId).setState((state) => {
    // Transcript pages do not contain facts returned by the session commands.
    // Keep those facts even when their response arrives before a page reload.
    const reset = {
      ...initialSessionState,
      agent: state.agent,
      settingClient: state.settingClient,
      settingsSwitch: state.settingsSwitch,
      compacting: state.compacting,
      lifecycle: state.lifecycle,
      pendingSteers: state.pendingSteers,
      placedSteers: state.placedSteers,
      stats: state.stats,
      commands: state.commands,
      models: state.models,
      pinnedModels: state.pinnedModels,
      tierModels: state.tierModels,
      thinkingLevels: state.thinkingLevels,
      context: state.context,
      modes: state.modes,
    };
    const preservedStatuses = Object.fromEntries(
      Object.entries(state.statuses).filter(([key]) => SELECTION_STATUS_KEYS.has(key) || guard?.statuses.has(key)),
    );
    const preservedWidgets = guard === undefined ? [] : state.widgets.filter((key) => guard.widgets.has(key));
    // A bounded hub backlog is not a canonical page. Keep durable entries,
    // their deduplication ids, and custom projections while replaying hub state.
    if (preservePages) return { ...state, statuses: preservedStatuses, widgets: preservedWidgets };
    if (!protocolTranscripts.has(sessionId)) {
      return {
        ...reset,
        statuses: preservedStatuses,
        widgets: preservedWidgets,
      };
    }
    // A legacy socket reconnect replays its backlog. Keep the protocol snapshot
    // visible while that replay rebuilds Po-only state around it.
    const entries = state.entries.filter((entry) => PROTOCOL_ENTRY_KINDS.has(entry.kind));
    return {
      ...reset,
      entries,
      statuses: preservedStatuses,
      widgets: preservedWidgets,
      streaming: state.streaming,
      settled: state.settled,
      pendingUserEntries: state.pendingUserEntries,
      reconciledUserEntries: state.reconciledUserEntries,
      protocolUserEntryIds: state.protocolUserEntryIds,
      transcriptTurnIds: state.transcriptTurnIds,
      transcriptIdentities: state.transcriptIdentities,
    };
  });
  if (preservePages) return;
  history.delete(sessionId);
  historyStore.setState((state) => {
    const { [sessionId]: _dropped, ...rest } = state;
    return rest;
  });
}

export function dropSessionStore(sessionId: string): void {
  pendingTails.delete(sessionId);
  selectionRequests.delete(sessionId);
  selectionVersions.delete(sessionId);
  dropSettingClients(sessionId);
  stores.delete(sessionId);
  publishPortrait(sessionId);
  protocolTranscripts.delete(sessionId);
  replayGuards.delete(sessionId);
  clearPagedOlderHistory(sessionId);
}

/** Evicts oldest unheld session folds above `maxUnheld`, keeping drafts, attachments, approvals, and scroll anchors intact. */
export function evictUnheldSessionStores(
  heldSessionIds: ReadonlySet<string>,
  maxUnheld = MAX_UNHELD_SESSION_STORES,
): string[] {
  const unheld: string[] = [];
  for (const [sessionId, store] of stores) {
    if (heldSessionIds.has(sessionId)) continue;
    if (streamedSessions.state.has(sessionId)) continue;
    if (store.state.dialog !== null) continue;
    unheld.push(sessionId);
  }
  if (unheld.length <= maxUnheld) return [];
  const toEvict = unheld.slice(0, unheld.length - maxUnheld);
  for (const sessionId of toEvict) dropSessionStore(sessionId);
  return toEvict;
}

export function resetSessionStores(): void {
  pendingTails.clear();
  selectionRequests.clear();
  selectionVersions.clear();
  dropSettingClients();
  stores.clear();
  sessionPortraits.setState(() => new Map());
  protocolTranscripts.clear();
  replayGuards.clear();
  history.clear();
  historyStore.setState(() => ({}));
  streamedSessions.setState(() => new Set<string>());
  detachedStore.setState(() => initialSessionState);
}

/**
 * Asks for the facts the cockpit shows but Pi only reports on request.
 *
 * A session with no live protocol is skipped: it asks for these itself when it
 * connects, and a caller refreshing every listed session (after a settings save,
 * say) must not fail on one that is not open.
 */
export function refreshSessionFacts(sessionId: string): void {
  if (!hasSessionProtocol(sessionId)) return;
  sendFrame(sessionId, getStateCommand());
  sendFrame(sessionId, getSessionStatsCommand());
  sendFrame(sessionId, getCommandsCommand());
}

/**
 * Asks only for the usage figures, cheap enough to run once per message.
 *
 * `refreshSessionFacts` costs three round trips because it also re-reads the
 * state and the command list, and neither of those changes mid-turn.
 */
export function refreshSessionStats(sessionId: string): void {
  sendFrame(sessionId, getSessionStatsCommand());
}

/**
 * Asks what the model picker lists; Pi's answer depends on the current model. The picker opens on sessions that are not connected.
 * The host's pins arrive beside it so the picker can list them first; native passes its own host transport.
 */
export function loadModelChoices(sessionId: string | null = activeSessionId(), request?: ApiTransport): void {
  if (sessionId === null || !hasSessionProtocol(sessionId)) return;
  sendFrame(sessionId, getAvailableModelsCommand());
  sendFrame(sessionId, getAvailableThinkingLevelsCommand());
  void fetchTierModels(sessionId, request).then((tierModels) =>
    sessionStoreFor(sessionId).setState((state) => ({ ...state, tierModels })),
  );
  void fetchPinnedModels(sessionId, request).then((pinnedModels) =>
    sessionStoreFor(sessionId).setState((state) => ({ ...state, pinnedModels })),
  );
}

/**
 * Switches the model, then re-reads the facts Pi adjusts alongside it: the
 * thinking level gets clamped to what the new model accepts, and the level
 * list changes with it.
 */
export function selectModel(provider: string, modelId: string, sessionId: string | null = activeSessionId()): void {
  if (sessionId === null) return;
  if (sessionStoreFor(sessionId).state.settingClient?.enabled)
    return settingClientFor(sessionId)?.model('model', provider + '/' + modelId);
  sendFrame(sessionId, setModelCommand(provider, modelId));
  sendFrame(sessionId, getStateCommand());
  sendFrame(sessionId, getAvailableThinkingLevelsCommand());
}

function switchValues(value: unknown): boolean {
  return (
    isRecord(value) &&
    Object.values(value).every((values) => Array.isArray(values) && values.every((item) => typeof item === 'string'))
  );
}
function isSettingsSwitch(value: unknown): value is NonNullable<SessionState['settingsSwitch']> {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.phase === 'string' &&
    ['waiting', 'compacting', 'applying', 'complete', 'failed'].includes(value.phase) &&
    typeof value.retryable === 'boolean' &&
    (value.compactionFailed === undefined || typeof value.compactionFailed === 'boolean') &&
    (value.canSkipCompaction === undefined || typeof value.canSkipCompaction === 'boolean') &&
    (value.timestamp === undefined || (typeof value.timestamp === 'number' && Number.isFinite(value.timestamp))) &&
    (value.actual === undefined || switchValues(value.actual)) &&
    (value.winners === undefined || validWinners(value.winners)) &&
    (value.failedAxes === undefined ||
      (Array.isArray(value.failedAxes) && value.failedAxes.every((axis) => typeof axis === 'string'))) &&
    (value.queued === undefined ||
      (isRecord(value.queued) && typeof value.queued.id === 'string' && switchValues(value.queued.to))) &&
    switchValues(value.from) &&
    switchValues(value.to)
  );
}
export function applySettingsSwitch(sessionId: string, projection: unknown): void {
  const settingsSwitch = isSettingsSwitch(projection) ? projection : undefined;
  if (projection != null && !settingsSwitch) return;
  const store = sessionStoreFor(sessionId);
  const previous = store.state.settingsSwitch;
  if (previous === settingsSwitch || JSON.stringify(previous) === JSON.stringify(settingsSwitch)) return;
  // Never display an older target with a newer dispatch stamp.
  if (
    settingsSwitch?.winners &&
    Object.entries(previous?.winners ?? {}).some(([axis, winner]) => {
      const next = settingsSwitch.winners?.[axis];
      return next === undefined || next.revision < winner.revision;
    })
  )
    return;
  store.setState((state) => ({ ...state, settingsSwitch }));
  settingClientFor(sessionId)?.reconcile(settingsSwitch);
  if ((settingsSwitch?.phase === 'complete' || settingsSwitch?.phase === 'failed') && hasSessionProtocol(sessionId)) {
    selectionRequests.delete(sessionId);
    void refreshSessionSelection(sessionId);
    refreshSessionStats(sessionId);
    sendFrame(sessionId, getStateCommand());
    sendFrame(sessionId, getAvailableThinkingLevelsCommand());
  }
}

export function retrySettingsSwitch(sessionId: string, id: string, withoutCompaction?: boolean): void {
  const change = sessionStoreFor(sessionId).state.settingsSwitch;
  if (sessionStoreFor(sessionId).state.settingClient?.enabled) {
    if (change?.id === id && change.retryable && (!withoutCompaction || change.canSkipCompaction === true))
      void settingClientFor(sessionId)?.recover('retry', id, withoutCompaction);
    return;
  }
  if (!withoutCompaction && change?.id === id && change.phase === 'failed' && change.retryable)
    sendFrame(sessionId, { type: 'retry_settings_switch', id });
}

/** Read back server state rather than optimistically enabling priority. */
export function selectFastMode(enabled: boolean, sessionId: string | null = activeSessionId()): void {
  if (sessionId === null) return;
  if (sessionStoreFor(sessionId).state.settingClient?.enabled)
    return settingClientFor(sessionId)?.model('fast', String(enabled));
  const agent = sessionStoreFor(sessionId).state.agent;
  if (agent?.provider !== 'openai-codex') return;
  sendFrame(sessionId, { type: 'set_fast_mode', enabled });
  sendFrame(sessionId, getStateCommand());
}

/** Locking aborts a running local turn; the snapshot reports the new state back. */
export function setAgentLock(locked: boolean, sessionId: string | null = activeSessionId()): void {
  if (sessionId === null) return;
  sendFrame(sessionId, { type: 'set_agent_lock', locked });
  sendFrame(sessionId, getStateCommand());
}

/** The set reply carries nothing back, so get_state is what updates the chip. */
export function selectThinkingLevel(level: string, sessionId: string | null = activeSessionId()): void {
  if (sessionId === null) return;
  if (sessionStoreFor(sessionId).state.settingClient?.enabled)
    return settingClientFor(sessionId)?.model('thinking', level);
  sendFrame(sessionId, setThinkingLevelCommand(level));
  sendFrame(sessionId, getStateCommand());
}

function isRegisteredAction(state: SessionState, text: string): boolean {
  const name = /^\/(\S+)(?:\s|$)/u.exec(text)?.[1];
  return (
    name !== undefined &&
    state.commands.some((command) => command.name === name && command.source !== 'skill' && command.source !== 'prompt')
  );
}

/** Sends a prompt, or steers an active run. Only non-journaled actions get a local echo. */
export function submitMessage(
  text: string,
  images: RpcImage[] = [],
  sessionId: string | null = activeSessionId(),
): void {
  const trimmed = text.trim();
  if (!trimmed || sessionId === null) return;
  const store = sessionStoreFor(sessionId);
  // A built-in is an action, not something to say: steering the run with the
  // text, or prompting with it, would reach the model as literal characters.
  const builtin = builtinCommandFrame(trimmed);
  if (builtin) {
    if (builtin.type === 'compact' && builtin.clear !== true) {
      void submitMessageWithAck(trimmed, [], sessionId);
      return;
    }
    sendFrame(sessionId, builtin);
    return;
  }
  // Streaming is not proof of run ownership. Prompt admission chooses steer or follow-up on the server.
  // Ordinary messages appear only when durably published, with the admitted sender snapshot.
  if (isRegisteredAction(store.state, trimmed)) store.setState((state) => appendUserPrompt(state, trimmed));
  sendFrame(sessionId, promptCommand(trimmed, images));
}

/** The composer retains its draft until the server acknowledges admission. */
export async function submitMessageWithAck(
  text: string,
  images: RpcImage[] = [],
  sessionId: string | null = activeSessionId(),
  requestId: string = newClientRequestId(),
  onAccepted?: (receiptId?: string) => void,
  targetOperationId?: string,
): Promise<boolean> {
  const trimmed = text.trim();
  if (!trimmed || sessionId === null) return false;
  const store = sessionStoreFor(sessionId);
  const builtin = builtinCommandFrame(trimmed);
  const echoAction = builtin === undefined && isRegisteredAction(store.state, trimmed);
  const localId = echoAction ? `u${store.state.nextId}` : undefined;
  if (echoAction) store.setState((state) => appendUserPrompt(state, trimmed));
  let accepted = false;
  try {
    const response = await sendFrameWithAck(
      sessionId,
      builtin ??
        (targetOperationId === undefined
          ? promptCommand(trimmed, images, requestId)
          : steerCommand(trimmed, images, requestId, targetOperationId)),
      builtin || echoAction || trimmed.startsWith('/') ? undefined : onAccepted,
    );
    accepted = response.success;
    if (
      !accepted &&
      !response.reported &&
      (targetOperationId !== undefined ||
        store.state.settingClient?.enabled ||
        response.uncertain === true ||
        response.error?.includes('uncertain'))
    )
      store.setState((state) => reduceSession(state, { type: 'error', message: response.error }));
    return accepted;
  } finally {
    if (!accepted && localId !== undefined)
      store.setState((state) =>
        state.pendingUserEntries.some(({ id }) => id === localId)
          ? {
              ...state,
              entries: state.entries.filter(({ id }) => id !== localId),
              pendingUserEntries: state.pendingUserEntries.filter(({ id }) => id !== localId),
            }
          : state,
      );
  }
}

/** Why a message cannot be rewound right now; undefined reason means it can. */
export interface RewindAvailability {
  available: boolean;
  reason?: 'disconnected' | 'dormant' | 'streaming' | 'busy';
  /** English fallback copy for the reason, for a disabled tooltip. */
  message?: string;
}

const REWIND_REASONS: Record<NonNullable<RewindAvailability['reason']>, string> = {
  disconnected: 'Rewind needs a live connection.',
  dormant: 'Wake the session to rewind.',
  streaming: 'Wait for the response to finish to rewind.',
  busy: 'Rewinding...',
};

/** Sessions with a rewind awaiting acknowledgement. */
export const rewindBusyStore = new Store<Readonly<Record<string, true>>>({});

export function rewindAvailability(sessionId: string | null = activeSessionId()): RewindAvailability {
  const unavailable = (reason: NonNullable<RewindAvailability['reason']>): RewindAvailability => ({
    available: false,
    reason,
    message: REWIND_REASONS[reason],
  });
  if (sessionId === null || !hasSessionProtocol(sessionId)) return unavailable('disconnected');
  if (rewindBusyStore.state[sessionId]) return unavailable('busy');
  if (sessionsStore.state.byId[sessionId]?.summary?.dormant === true) return unavailable('dormant');
  const state = sessionStoreFor(sessionId).state;
  const active = state.lifecycle === null ? state.streaming : state.lifecycle.operation !== null;
  return active ? unavailable('streaming') : { available: true };
}

/** Logs the cause of a failed rewind by name only, because a message can quote session content. */
function rewindFailed(sessionId: string, itemId: string, error: unknown): void {
  dashboardLogger.warn('Rewind failed:', {
    errorName: error instanceof Error ? error.name : typeof error,
  });
  rewindNotice(
    sessionId,
    itemId,
    hasSessionProtocol(sessionId) ? "Couldn't rewind this message." : REWIND_REASONS.disconnected,
  );
}

function rewindNotice(sessionId: string, itemId: string, body: string): void {
  pushInAppNotice({
    eventKey: `rewind:${sessionId}:${itemId}:${String(Date.now())}`,
    title: body,
    sessionId,
    tone: 'info',
  });
}

/**
 * Rewinds to a message and resolves whether the host accepted it. Never rejects: a missing
 * connection or a refusal posts a calm notice instead.
 */
export async function rewindToMessageWithAck(
  itemId: string,
  sessionId: string | null = activeSessionId(),
): Promise<boolean> {
  if (sessionId === null || itemId === '') return false;
  if (!hasSessionProtocol(sessionId)) {
    rewindNotice(sessionId, itemId, REWIND_REASONS.disconnected);
    return false;
  }
  rewindBusyStore.setState((state) => ({ ...state, [sessionId]: true }));
  try {
    const response = await sendFrameWithAck(sessionId, rewindCommand(itemId));
    if (!response.success)
      rewindNotice(
        sessionId,
        itemId,
        response.error === 'The session protocol is not connected.'
          ? REWIND_REASONS.disconnected
          : "Couldn't rewind this message.",
      );
    return response.success;
  } catch (error) {
    rewindFailed(sessionId, itemId, error);
    return false;
  } finally {
    rewindBusyStore.setState((state) => {
      const { [sessionId]: _, ...rest } = state;
      return rest;
    });
  }
}

/** Fire-and-forget rewind. Never throws, even while disconnected. */
export function rewindToMessage(itemId: string, sessionId: string | null = activeSessionId()): void {
  if (sessionId === null || itemId === '') return;
  try {
    sendFrame(sessionId, rewindCommand(itemId));
  } catch (error) {
    rewindFailed(sessionId, itemId, error);
  }
}

export function queueFollowUp(
  text: string,
  images: RpcImage[] = [],
  sessionId: string | null = activeSessionId(),
): void {
  const trimmed = text.trim();
  if (!trimmed || sessionId === null) return;
  sendFrame(sessionId, enqueueAutomaticCommand(trimmed, images));
}

/** A queued submission is acknowledged by the server; consumption is a later lifecycle event. */
export async function queueFollowUpWithAck(
  text: string,
  images: RpcImage[] = [],
  sessionId: string | null = activeSessionId(),
): Promise<boolean> {
  const trimmed = text.trim();
  if (!trimmed || sessionId === null) return false;
  const response = await sendFrameWithAck(sessionId, enqueueAutomaticCommand(trimmed, images));
  if (
    !response.success &&
    (sessionStoreFor(sessionId).state.settingClient?.enabled || response.error?.includes('uncertain'))
  )
    sessionStoreFor(sessionId).setState((state) => reduceSession(state, { type: 'error', message: response.error }));
  return response.success;
}

export async function clearQueuedMessages(sessionId: string | null = activeSessionId()): Promise<void> {
  if (sessionId === null) throw new Error('The session protocol is not connected.');
  const response = await sendFrameWithAck(sessionId, clearQueueCommand());
  if (!response.success) throw new Error(response.error ?? 'Could not clear queued messages.');
}

/** Requests server-owned removal; the authoritative snapshot removes the row on success. */
export async function deleteQueuedMessage(
  id: string,
  _knownQueueCount: number,
  sessionId: string | null = activeSessionId(),
): Promise<void> {
  if (sessionId === null) throw new Error('The session protocol is not connected.');
  const response = await sendFrameWithAck(sessionId, removeQueuedCommand(id));
  if (!response.success) throw new Error(response.error ?? 'Could not delete the queued message.');
  switch (response.data) {
    case 'removed':
      return;
    case 'in_flight':
      throw new Error('This message is already being delivered and cannot be deleted.');
    case 'already_consumed':
      throw new Error('This message has already been sent.');
    case 'not_found':
      throw new Error('This message is no longer queued. Refresh the session.');
    default:
      throw new Error('Deletion uncertain. Check the queue before trying again.');
  }
}

/** The caller captures the active target at click time; absent means expected idle. */
export async function promoteQueuedMessage(
  id: string,
  operationId?: string,
  sessionId: string | null = activeSessionId(),
): Promise<void> {
  if (sessionId === null) throw new Error('The session protocol is not connected.');
  const response = await sendFrameWithAck(sessionId, promoteQueuedCommand(id, operationId));
  if (!response.success) throw new Error(response.error ?? 'Could not send the queued message.');
  switch (response.data) {
    case 'promoted':
      return;
    case 'target_changed':
      throw new Error('The active run changed. Check the session before sending this message.');
    case 'in_flight':
      throw new Error('This message is already being delivered.');
    case 'not_found':
      throw new Error('This message is no longer queued. Refresh the session.');
    default:
      throw new Error('Delivery uncertain. Check the conversation before trying again.');
  }
}

export async function resumeQueuedMessages(sessionId: string | null = activeSessionId()): Promise<void> {
  if (sessionId === null) throw new Error('The session protocol is not connected.');
  const response = await sendFrameWithAck(sessionId, resumeQueueCommand());
  if (!response.success) throw new Error(response.error ?? 'Could not resume queued messages.');
}

/**
 * Renames the session where the name actually lives: in the agent. Pi keeps
 * it in the session file and reports it back through get_state, which is
 * what the hub folds into every page's rail card.
 */
export function renameSession(name: string, sessionId: string | null = activeSessionId()): void {
  const trimmed = name.trim();
  if (!trimmed || sessionId === null) return;
  sendFrame(sessionId, setSessionNameCommand(trimmed));
  sendFrame(sessionId, getStateCommand());
}

/** Stops the active run. False when no session protocol is bound, so an offline click never throws. */
export function abortRun(sessionId: string | null = activeSessionId()): boolean {
  if (sessionId === null || !hasSessionProtocol(sessionId)) return false;
  sendFrame(sessionId, abortCommand(sessionStoreFor(sessionId).state.lifecycle?.operation?.id));
  return true;
}

/** Stops the run and everything detached from it. False when no session protocol is bound. */
export function stopAllRuns(sessionId: string | null = activeSessionId()): boolean {
  if (sessionId === null || !hasSessionProtocol(sessionId)) return false;
  sendFrame(sessionId, stopAllCommand());
  return true;
}

/** Dismisses a failed retryable settings switch; resolves with the server's acknowledgement. */
export async function dismissSettingsSwitch(sessionId: string, id: string): Promise<boolean> {
  const change = sessionStoreFor(sessionId).state.settingsSwitch;
  if (change?.id !== id || change.phase !== 'failed') return false;
  if (sessionStoreFor(sessionId).state.settingClient?.enabled)
    return settingClientFor(sessionId)?.recover('dismiss', id) ?? false;
  return (await sendFrameWithAck(sessionId, dismissSettingsSwitchCommand(id))).success;
}

export function runCommand(name: string, sessionId: string | null = activeSessionId()): void {
  if (sessionId === null) return;
  const slashed = name.startsWith('/') ? name : `/${name}`;
  const builtin = builtinCommandFrame(slashed);
  if (builtin) {
    void submitMessageWithAck(slashed, [], sessionId);
    return;
  }
  sendFrame(sessionId, promptCommand(slashed));
}

/**
 * Sends a dialog answer and keeps the dialog open until the server acknowledges it or another tab's
 * answer closes it. A refusal leaves the dialog open with `dialogError` so the person can answer again.
 */
async function answerDialog(id: string, frame: Record<string, unknown>, sessionId: string | null): Promise<boolean> {
  if (sessionId === null) return false;
  const store = sessionStoreFor(sessionId);
  if (store.state.dialog?.id !== id || store.state.dialogPendingId === id) return false;
  store.setState((state) => {
    const { dialogError: _error, ...rest } = state;
    return { ...rest, dialogPendingId: id };
  });
  const response = await sendFrameWithAck(sessionId, frame);
  store.setState((state) => {
    if (state.dialogPendingId !== id) return state;
    if (response.success && state.dialog?.id === id) return clearDialog(state);
    const { dialogPendingId: _pending, ...rest } = state;
    if (response.success) return rest;
    return { ...rest, dialogError: response.error ?? 'Could not send the answer. Try again.' };
  });
  return response.success;
}

export function answerDialogValue(id: string, value: string, sessionId: string | null = activeSessionId()): void {
  void answerDialog(id, dialogValue(id, value), sessionId);
}

export function answerDialogConfirm(
  id: string,
  confirmed: boolean,
  sessionId: string | null = activeSessionId(),
): void {
  void answerDialog(id, dialogConfirmed(id, confirmed), sessionId);
}

export function cancelDialog(id: string, sessionId: string | null = activeSessionId()): void {
  void answerDialog(id, dialogCancelled(id), sessionId);
}

export function bindSettingClient(sessionId: string, get: () => Promise<SessionSwitchRef>) {
  return settingClientFor(sessionId, sessionStoreFor(sessionId))!.connect(get);
}
export function loadSettingOptions(sessionId: string, axis: OptionAxis, request?: ApiTransport) {
  return settingClientFor(sessionId, sessionStoreFor(sessionId))!.options(axis, request);
}
export function pickSetting(sessionId: string, axis: OptionAxis, values: string[], request?: ApiTransport) {
  settingClientFor(sessionId)?.pick(axis, [...values], request);
}
export function pickMode(sessionId: string, id: string, enabled: boolean, needsAnswer = false, request?: ApiTransport) {
  const client = settingClientFor(sessionId);
  if (needsAnswer) return client?.answer(id, () => submitMessageWithAck('/mode ' + id, [], sessionId));
  client?.pick('mode', enabled ? [id] : [], request, id);
}
export async function confirmSettingsSend(sessionId: string, id: string): Promise<boolean> {
  return settingClientFor(sessionId)?.recover('confirm', id) ?? false;
}
