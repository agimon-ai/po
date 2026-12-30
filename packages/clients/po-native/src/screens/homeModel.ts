import { assistantCardLabel, type AssistantIdentityFacts } from '@agimon-ai/po-core/hubChannel';
import {
  t,
  type HomeKind,
  type WebTemplateRailSession,
  type WebTemplateRailWorkspace,
} from '@agimon-ai/po-core/native';
import type { HomeHostRead, InstalledHomeContribution } from '@agimon-ai/po-web-dashboard/core';
import type { SessionSummary } from '@agimon-ai/po-web-dashboard/types';

import type { HomeReadState } from '../app/homeState';

/** Preserve equal subtrees of plain JSON-like data without mutating either input. */
export function keepEqual<T>(previous: T, next: T): T {
  if (Object.is(previous, next)) return previous;
  if (!previous || !next || typeof previous !== 'object' || typeof next !== 'object') return next;
  if (Array.isArray(previous) !== Array.isArray(next)) return next;
  const plain = (value: object) =>
    Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null;
  if (!plain(previous) || !plain(next)) return next;
  const before = previous as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  const keys = Object.keys(after);
  let equal = Object.keys(before).length === keys.length;
  const shared = (Array.isArray(next) ? [...next] : { ...after }) as Record<string, unknown>;
  for (const key of keys) {
    shared[key] = keepEqual(before[key], after[key]);
    if (!Object.hasOwn(before, key) || !Object.is(shared[key], before[key])) equal = false;
  }
  if (Array.isArray(previous) && Array.isArray(next) && previous.length !== next.length) equal = false;
  return equal ? previous : (shared as T);
}

export interface NeedsYouItem {
  session: WebTemplateRailSession;
  workspaceName: string;
  /** `input`: the agent asked something. `failed`: a run broke and is stopped. */
  kind: 'input' | 'failed';
}

/** Read the same way as the session card. */
function isFailed(status: string): boolean {
  return status.startsWith('failed') || status.includes(' failed');
}

/**
 * Sessions blocked on the person, questions first. A finished session is not here: every idle
 * session reads "done", so listing them would turn Home into the session list.
 */
export function needsYou(workspaces: readonly WebTemplateRailWorkspace[]): NeedsYouItem[] {
  const items = workspaces.flatMap((workspace) =>
    workspace.sessions.flatMap((session): NeedsYouItem[] => {
      const workspaceName = workspace.kind === 'session' ? '' : workspace.name;
      if (session.awaitingInput) return [{ session, workspaceName, kind: 'input' }];
      if (isFailed(session.status)) return [{ session, workspaceName, kind: 'failed' }];
      return [];
    }),
  );
  return [...items.filter((item) => item.kind === 'input'), ...items.filter((item) => item.kind === 'failed')];
}

/** "A and B and C", the way the coverage line names computers. */
function joinAnd(labels: readonly string[]): string {
  return labels.reduce(
    (joined, label) => (joined ? t('native.homeModel.and', '{a} and {b}', { a: joined, b: label }) : label),
    '',
  );
}

/** Which computers were checked and which are offline, so their items are missing. */
function offlineCoverage(online: readonly string[], offline: readonly string[]): string {
  const vars = {
    online: joinAnd(online) || t('native.homeModel.noComputer', 'No computer'),
    offline: joinAnd(offline),
  };
  return offline.length === 1
    ? t('native.homeModel.offlineOne', '{online} checked · {offline} is offline, so its items are missing.', vars)
    : t('native.homeModel.offlineMany', '{online} checked · {offline} are offline, so their items are missing.', vars);
}

/** The header line: outcome first, and calm whatever the count. */
export function homeSummary(workspaces: readonly WebTemplateRailWorkspace[]): string {
  const sessions = workspaces.flatMap((workspace) => workspace.sessions);
  if (sessions.length === 0)
    return t('native.homeModel.empty', 'Start a session in Po on your computer and it will appear here.');
  const waiting = needsYou(workspaces).length;
  if (waiting === 1)
    return t('native.homeModel.waitingOne', 'One session would like your eye, whenever you are ready.');
  if (waiting > 1)
    return t('native.homeModel.waitingMany', '{count} sessions would like your eye, whenever you are ready.', {
      count: String(waiting),
    });
  // ponytail: the status fallback only covers older hosts and previews without `running`.
  const running = sessions.filter((session) => session.running ?? session.status.startsWith('running')).length;
  if (running === 1)
    return t('native.homeModel.runningOne', 'Po is working on one session. Nothing needs you right now.');
  if (running > 1)
    return t('native.homeModel.runningMany', 'Po is working on {count} sessions. Nothing needs you right now.', {
      count: String(running),
    });
  return t('native.homeModel.calm', 'Nothing needs you right now.');
}

export interface HomeAttentionRow {
  id: string;
  title: string;
  detail: string;
  kind: HomeKind | 'attention';
  sessionId?: string;
  workspaceId?: string;
  source?: string;
  destination?: string;
  updatedAt: string;
  /** The computer this row came from, shown only when several computers are paired. */
  hostLabel?: string;
}

export interface HomeOverview {
  rows: HomeAttentionRow[];
  total: number;
  summary: string;
  coverage: string;
  complete: boolean;
  working: { label: string; running: number; queued: number }[];
}

const RANK: Record<HomeAttentionRow['kind'], number> = {
  decision: 0,
  failure: 1,
  attention: 2,
  blocked: 3,
  paused: 4,
  running: 5,
  queued: 6,
  completed: 7,
};
/** What needs the person most comes first, then the most recent. */
function byNeed(a: HomeAttentionRow, b: HomeAttentionRow): number {
  return (
    RANK[a.kind] - RANK[b.kind] ||
    (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) ||
    a.id.localeCompare(b.id)
  );
}

/** Typed hub facts only. A rail's human-readable status is not a failure API. */
function overviewSummary(rows: readonly HomeAttentionRow[], complete: boolean): string {
  if (rows.length === 0) {
    return complete
      ? t('native.homeModel.allClear', 'Nothing needs your eye in the checked sources.')
      : t('native.homeModel.partial', 'Here is what Po can see so far.');
  }
  const decisions = rows.filter((row) => row.kind === 'decision').length;
  const workflowItems = rows.length - decisions;
  const parts: string[] = [];
  if (decisions > 0) {
    parts.push(
      decisions === 1
        ? t('native.homeModel.unit.decisionOne', '1 approval or question')
        : t('native.homeModel.unit.decisionMany', '{count} approvals or questions', { count: String(decisions) }),
    );
  }
  if (workflowItems > 0) {
    parts.push(
      workflowItems === 1
        ? t('native.homeModel.unit.attentionOne', '1 workflow item')
        : t('native.homeModel.unit.attentionMany', '{count} workflow items', { count: String(workflowItems) }),
    );
  }
  const headline = t('native.homeModel.waitingUnits', '{items} would like your eye, whenever you are ready.', {
    items: joinAnd(parts),
  });
  return complete
    ? headline
    : `${headline} ${t('native.homeModel.partialSuffix', 'Some sources could not be fully checked.')}`;
}

export function homeOverview(
  state: HomeReadState,
  sessions: readonly SessionSummary[],
  workspaces: readonly WebTemplateRailWorkspace[],
  contributions: readonly InstalledHomeContribution[],
): HomeOverview {
  const snapshot = state.snapshot;
  // Autonomous recovery and objective risk have their own Home sections, not personal asks.
  const operational = (source: string) => source === 'blockers' || source === 'operational-health';
  const contributionFor = (source: string, workspaceId?: string) =>
    contributions.find(
      (item) => item.data.source === source && (item.mount.scope === 'host' || item.mount.workspaceId === workspaceId),
    );
  const rows: HomeAttentionRow[] = [];
  const packageSessions = new Set<string>();
  for (const item of snapshot?.items ?? []) {
    const contribution = contributionFor(item.source, item.workspaceId);
    if (!contribution || operational(item.source)) continue;
    packageSessions.add(item.sessionId);
    rows.push({
      ...item,
      id: JSON.stringify([item.source, item.workspaceId, item.id]),
      detail: [contribution.data.label, item.detail].filter(Boolean).join(' · '),
      ...(contribution.data.destination ? { destination: contribution.data.destination } : {}),
    });
  }
  for (const session of sessions) {
    const base = { sessionId: session.id, workspaceId: session.workspaceId, updatedAt: session.updatedAt };
    if (session.awaitingInput && !session.dormant)
      rows.push({
        ...base,
        id: `input:${session.id}`,
        title: session.name || t('native.homeModel.untitled', 'Untitled'),
        kind: 'decision',
        detail: t('native.homeModel.waitingInput', 'Waiting for your input'),
      });
    else if ((session.pendingApprovalCount ?? 0) > 0)
      rows.push({
        ...base,
        id: `approval:${session.id}`,
        title: session.name || t('native.homeModel.untitled', 'Untitled'),
        kind: 'decision',
        detail: t('native.homeModel.waitingApproval', 'Waiting for approval · {count}', {
          count: session.pendingApprovalCount ?? 0,
        }),
      });
    else if (!session.dormant && session.activity?.attention && !packageSessions.has(session.id))
      rows.push({
        ...base,
        id: `attention:${session.id}`,
        title: session.name || t('native.homeModel.untitled', 'Untitled'),
        kind: 'attention',
        detail: session.activity.label,
      });
    if (session.dormant) continue;
    for (const setup of session.pendingSetups ?? []) {
      if (setup.status !== 'failed' && setup.status !== 'interrupted') continue;
      rows.push({
        ...base,
        id: `setup:${session.id}:${setup.id}`,
        title: setup.name,
        kind: 'failure',
        detail:
          setup.status === 'failed'
            ? t('native.homeModel.setupFailed', 'Session setup failed')
            : t('native.homeModel.setupInterrupted', 'Session setup interrupted'),
        updatedAt: setup.createdAt,
      });
    }
  }
  for (const workspace of workspaces) {
    if (workspace.available || workspace.kind === 'session') continue;
    rows.push({
      id: `workspace:${workspace.id}`,
      title: workspace.name,
      workspaceId: workspace.id,
      kind: 'attention',
      detail: t('native.homeModel.workspaceUnavailable', 'Workspace is unavailable on your computer'),
      updatedAt: '',
    });
  }
  rows.sort(byNeed);
  const statuses = snapshot?.sources.filter((item) => contributionFor(item.source, item.workspaceId)) ?? [];
  const ready = statuses.filter((item) => item.coverage === 'ready').length;
  const missing = contributions.filter(
    (contribution) =>
      !statuses.some(
        (status) =>
          status.source === contribution.data.source &&
          (contribution.mount.scope === 'host' || contribution.mount.workspaceId === status.workspaceId),
      ),
  ).length;
  const dormant = sessions.filter((session) => session.dormant).length;
  const complete =
    state.supported === true &&
    snapshot !== undefined &&
    !state.error &&
    missing === 0 &&
    dormant === 0 &&
    statuses.length > 0 &&
    ready === statuses.length &&
    workspaces.every((item) => item.available);
  const bySource = new Map<string, { label: string; running: number; queued: number }>();
  for (const item of statuses) {
    const counts = item.counts;
    const contribution = contributionFor(item.source, item.workspaceId);
    if (!counts || !contribution || (counts.running === 0 && counts.queued === 0)) continue;
    const total = bySource.get(item.source) ?? { label: contribution.data.label, running: 0, queued: 0 };
    total.running += counts.running;
    total.queued += counts.queued;
    bySource.set(item.source, total);
  }
  const working = [...bySource.values()];
  const runningSessions = sessions.filter((session) => !session.dormant && session.phase !== 'idle').length;
  if (runningSessions > 0)
    working.unshift({ label: t('native.home.workingSessions', 'Sessions'), running: runningSessions, queued: 0 });
  const remoteTotal = statuses.reduce(
    (total, status) =>
      total +
      (!operational(status.source) && status.counts
        ? status.counts.decision + status.counts.failure + status.counts.blocked + status.counts.paused
        : 0),
    0,
  );
  const coverage = state.error
    ? t('native.homeModel.refreshFailed', 'Could not refresh: {error}', { error: state.error })
    : state.supported === false
      ? t(
          'native.homeModel.unsupported',
          'This host does not share package summaries yet. Session requests are still shown.',
        )
      : state.supported === null
        ? t('native.homeModel.connecting', 'Connecting to Po on your computer.')
        : !snapshot
          ? t('native.homeModel.checking', 'Checking package summaries.')
          : statuses.length === 0
            ? t('native.homeModel.noSummaries', 'No active package summaries are available yet.')
            : t('native.homeModel.coverage', '{ready} of {total} sources checked · Updated {time}', {
                ready,
                total: statuses.length + missing,
                time: new Date(snapshot.observedAt).toLocaleTimeString(),
              });
  return {
    rows,
    total:
      rows.length +
      Math.max(
        0,
        remoteTotal -
          (snapshot?.items.filter((item) => !operational(item.source) && contributionFor(item.source, item.workspaceId))
            .length ?? 0),
      ),
    summary: overviewSummary(rows, complete),
    coverage:
      coverage +
      (dormant > 0 ? t('native.homeModel.dormant', ' · {count} saved sessions not checked', { count: dormant }) : ''),
    complete,
    working,
  };
}

/**
 * One Home over several paired computers. Each computer's overview is built from its own reader and
 * sessions; the phone only joins them, tagging every row with the computer it came from. An offline
 * computer's items are missing, so the result is never an all-clear while one is offline.
 */
export function mergeHomeOverviews(
  parts: readonly { hostId: string; label: string; online: boolean; overview: HomeOverview }[],
  qualify: (hostId: string, sessionId: string) => string,
): HomeOverview {
  const rows = parts
    .flatMap(({ hostId, label, overview }) =>
      overview.rows.map((row) => ({
        ...row,
        id: JSON.stringify([hostId, row.id]),
        ...(row.sessionId ? { sessionId: qualify(hostId, row.sessionId) } : {}),
        hostLabel: label,
      })),
    )
    .sort(byNeed);
  const working = new Map<string, { label: string; running: number; queued: number }>();
  for (const part of parts)
    for (const item of part.overview.working) {
      const total = working.get(item.label) ?? { label: item.label, running: 0, queued: 0 };
      total.running += item.running;
      total.queued += item.queued;
      working.set(item.label, total);
    }
  const offline = parts.filter((part) => !part.online).map((part) => part.label);
  const online = parts.filter((part) => part.online);
  const complete = offline.length === 0 && parts.every((part) => part.overview.complete);
  const coverage =
    offline.length > 0
      ? offlineCoverage(
          online.map((part) => part.label),
          offline,
        )
      : parts.map((part) => `${part.label}: ${part.overview.coverage}`).join(' · ');
  return {
    rows,
    total: parts.reduce((sum, part) => sum + part.overview.total, 0),
    summary: overviewSummary(rows, complete),
    coverage,
    complete,
    working: [...working.values()],
  };
}

/** Restrict the store to Home's scoped, readable sessions. Approvals own their separate queue. */
export function messageAttention(
  sessions: readonly { id: string; entry: { summary: AssistantIdentityFacts; attach?: string } }[],
  summaries: typeof import('@agimon-ai/po-web-dashboard/core').railSummaries.state,
) {
  const readable = sessions.filter(({ entry }) => entry.attach !== 'refused');
  const rows = readable
    .flatMap(({ id, entry }) =>
      (summaries.get(id)?.attention ?? []).map((item) => ({
        sessionId: id,
        name: assistantCardLabel(entry.summary) || entry.summary.name || t('native.app.session', 'Session'),
        ...item,
      })),
    )
    .sort((a, b) => b.createdAt - a.createdAt);
  const mentions = rows.filter((item) => item.kind === 'mention').length;
  return {
    rows,
    mentions,
    replies: rows.length - mentions,
    partial: readable.some(({ id }) => !summaries.has(id)),
    shared: readable.some(({ id }) => {
      const summary = summaries.get(id);
      return summary && summary.hostMode !== 'personal';
    }),
  };
}

/** Only share health facts with the same host's contributing plugin. */
export function healthSnapshot(read: HomeHostRead, pluginId: string) {
  const source = 'operational-health';
  const snapshot = read.snapshot;
  const status = snapshot?.sources.find((item) => item.source === source);
  if (
    read.error !== undefined ||
    !snapshot ||
    !status?.counts ||
    status.coverage === 'unavailable' ||
    !read.contributions.some((entry) => entry.pluginId === pluginId && entry.data.source === source)
  )
    return undefined;
  return {
    version: snapshot.version,
    observedAt: snapshot.observedAt,
    sources: [status],
    counts: status.counts,
    total: status.counts.failure,
    items: snapshot.items.filter((item) => item.source === source),
  };
}
