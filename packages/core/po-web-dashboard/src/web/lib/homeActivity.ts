import type { HomeItem, HomeKind, HomeSnapshot } from '@agimon-ai/po-core/sessionProtocol';
import { currentLocale, DEFAULT_LOCALE, t, type DashboardTileData } from '@agimon-ai/po-core/web';
import type { DotTone } from '@agimon-ai/po-web-components';
import { formatRunDuration } from '@agimon-ai/po-web-components/text';

import { splitHostId } from './hostIdentity';
import type { InstalledHomeContribution } from './pluginRegistry';
import { pendingAsksCount, railSessionStatus, type RailSessionInput } from './sessionRailModel';

/** Rows past this stay behind "Show earlier" even when it is open. */
const EARLIER_LIMIT = 50;
const ATTENTION_KINDS: readonly HomeKind[] = ['decision', 'failure', 'blocked', 'paused'];
/** Rows per page of the Today timeline, so a busy day stays one screen tall. */
export const TODAY_PAGE_SIZE = 8;
/** Rows per page of Waiting on you, so a hundred agents asking stay one glance tall. */
export const WAITING_PAGE_SIZE = 5;

function kindOutcome(kind: HomeKind): string {
  switch (kind) {
    case 'decision':
      return t('webDashboard.home.kind.decision', 'Waiting for your answer');
    case 'failure':
      return t('webDashboard.home.kind.failure', 'Failed');
    case 'blocked':
      return t('webDashboard.home.kind.blocked', 'Blocked');
    case 'paused':
      return t('webDashboard.home.kind.paused', 'Paused');
    case 'running':
      return t('webDashboard.home.kind.running', 'Running');
    case 'queued':
      return t('webDashboard.home.kind.queued', 'Queued');
    case 'completed':
      return t('webDashboard.home.kind.completed', 'Finished');
  }
}

const KIND_TONE: Record<HomeKind, DotTone> = {
  decision: 'magenta',
  failure: 'red',
  blocked: 'yellow',
  paused: 'yellow',
  running: 'green',
  queued: 'neutral',
  completed: 'green',
};

/** What a row opens: the session, and the Activity group that owns the item when there is one. */
export type HomeTarget =
  | { sessionId: string; destination?: string; hostId?: never; requestId?: never }
  // Resolve this opaque ID only after authorizing the session on the named host.
  | {
      hostId: string;
      sessionId: string;
      requestId: string;
      workspaceId?: string;
      revision?: number;
      destination?: never;
    };

export interface HomeActor {
  name: string;
  image?: string;
}

export interface HomeActivityItem {
  id: string;
  at: string;
  name: string;
  outcome: string;
  tone: DotTone;
  actor?: HomeActor;
  icon?: DashboardTileData['icon'];
  branch?: string;
  /** The contributing package's label, for a row that is not a session. */
  source?: string;
  /** The computer the row came from, only while more than one is read. */
  host?: string;
  target: HomeTarget;
}

export interface HomeWaitingItem {
  id: string;
  name: string;
  detail: string;
  /** How long it has waited, such as "14m". */
  waited?: string;
  actor?: HomeActor;
  failed?: boolean;
  /** The computer the row came from, only while more than one is read. */
  host?: string;
  target: HomeTarget;
}

export interface HomeSessionInput {
  id: string;
  entry: RailSessionInput;
  avatarUrl?: string;
}

/** One computer's Home read: absent until it answers, and absent for good where nothing can read it. */
export interface HomeHostRead {
  /** Undefined for the page's own host. */
  hostId?: string;
  label: string;
  snapshot?: HomeSnapshot;
  loading: boolean;
  error?: string;
  /** The Home contributions this host's plugins declared and the page may show. */
  contributions: readonly InstalledHomeContribution[];
}

export interface HomeActivityModel {
  operations?: boolean;
  summary: string;
  activity: HomeActivityItem[];
  /** Rows older than today are hidden behind "Show earlier". */
  earlier: boolean;
  waiting: HomeWaitingItem[];
  coverage: string;
}

interface Dated<T> {
  item: T;
  updatedAt: number;
}

function startOfDay(now: number): number {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  return day.getTime();
}

const FORMATS = {
  clock: { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' },
  weekday: { weekday: 'short' },
  date: { day: 'numeric', month: 'short' },
} as const satisfies Record<string, Intl.DateTimeFormatOptions>;
const formatters = new Map<string, Intl.DateTimeFormat>();

/** English keeps the browser's own region; a chosen language formats in that language. */
function format(kind: keyof typeof FORMATS, at: number): string {
  const locale = currentLocale();
  const key = `${locale}:${kind}`;
  let formatter = formatters.get(key);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat(locale === DEFAULT_LOCALE ? undefined : locale, FORMATS[kind]);
    formatters.set(key, formatter);
  }
  return formatter.format(at);
}

/** "09:58" today, "Wed 14:30" this week, "3 Nov" before that. */
export function homeTime(at: number, now: number): string {
  const today = startOfDay(now);
  if (at >= today) return format('clock', at);
  if (at >= today - 6 * 86_400_000) return `${format('weekday', at)} ${format('clock', at)}`;
  return format('date', at);
}

function things(count: number): string {
  return count === 1
    ? t('webDashboard.home.oneThing', 'one thing')
    : t('webDashboard.home.things', '{count} things', { count });
}

function sentence(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function list(labels: readonly string[]): string {
  return labels.length < 2
    ? (labels[0] ?? '')
    : t('webDashboard.home.listAnd', '{items} and {last}', {
        items: labels.slice(0, -1).join(', '),
        last: labels.at(-1) ?? '',
      });
}

function actorOf({ entry, avatarUrl }: HomeSessionInput): HomeActor | undefined {
  const profile = entry.summary.profile;
  if (profile === undefined) return undefined;
  return { name: profile.displayName ?? profile.name, ...(avatarUrl === undefined ? {} : { image: avatarUrl }) };
}

/** The rail's own status copy and facts, so Home and the sidebar never disagree about a session. */
function sessionTone({ summary, attach }: RailSessionInput): DotTone {
  if ((summary.pendingApprovalCount ?? 0) > 0 || pendingAsksCount(summary.pendingAsks) > 0) return 'magenta';
  if (attach === 'refused' || summary.dormant === true) return 'neutral';
  if (summary.awaitingInput) return 'magenta';
  if (summary.activity?.tone === 'paused') return 'blue';
  if (summary.phase !== 'idle' || summary.backgroundWorkActive === true) return 'green';
  if (summary.activity?.attention === true) return 'yellow';
  return summary.everPrompted || summary.lastSettledAt !== undefined ? 'green' : 'neutral';
}

function contributionFor(
  contributions: readonly InstalledHomeContribution[],
  item: Pick<HomeItem, 'source' | 'workspaceId'>,
): InstalledHomeContribution | undefined {
  return contributions.find(
    (entry) =>
      entry.data.source === item.source &&
      (entry.mount.scope === 'host' || entry.mount.workspaceId === item.workspaceId),
  );
}

function coverageLine(host: HomeHostRead, several: boolean, place: string): string | undefined {
  const contributions = host.contributions;
  const labels = [...new Set(contributions.map((entry) => entry.data.label))];
  if (labels.length === 0) return undefined;
  const prefix = several ? t('webDashboard.home.coverage.hostPrefix', '{host}: ', { host: host.label }) : '';
  if (host.error !== undefined)
    return `${prefix}${t('webDashboard.home.coverage.unreadable', '{sources} could not be read. Sessions are still shown.', { sources: list(labels) })}`;
  if (host.snapshot === undefined)
    return host.loading
      ? `${prefix}${t('webDashboard.home.coverage.checking', 'Checking {sources}.', { sources: list(labels) })}`
      : undefined;
  const sources = new Map<string, boolean>();
  for (const status of host.snapshot.sources) {
    const label = contributionFor(contributions, status)?.data.label;
    if (label !== undefined) sources.set(label, (sources.get(label) ?? true) && status.coverage === 'ready');
  }
  if (sources.size === 0)
    return `${prefix}${t('webDashboard.home.coverage.nothingYet', 'Nothing from {sources} yet.', { sources: list(labels) })}`;
  const unread = [...sources].filter(([, ready]) => !ready).map(([label]) => label);
  const at = format('clock', Date.parse(host.snapshot.observedAt));
  const vars = { read: sources.size - unread.length, total: sources.size, place, at };
  const checked = several
    ? t('webDashboard.home.coverage.checked', 'Checked {read} of {total} sources at {at}.', vars)
    : t('webDashboard.home.coverage.checkedPlace', 'Checked {read} of {total} sources {place} at {at}.', vars);
  return `${prefix}${checked}${
    unread.length > 0
      ? ` ${t('webDashboard.home.coverage.unreadSources', '{sources} could not be read.', { sources: list(unread) })}`
      : ''
  }`;
}

function operational(source: string) {
  return source === 'blockers' || source === 'operational-health';
}

function operationsSummary(hosts: readonly HomeHostRead[], completed: number, decisions: number) {
  let blocked = 0;
  let risk = 0;
  const unavailable = t('webDashboard.home.operations.unavailable', 'Coverage unavailable.');
  const lines = hosts.map((host) => {
    const snapshot = host.snapshot;
    const prefix = host.label + ' · ';
    if (!snapshot || host.error !== undefined) return prefix + unavailable;
    const statuses = snapshot.sources.filter((status) => contributionFor(host.contributions, status));
    const missing = host.contributions.filter((entry) => !statuses.some((status) => contributionFor([entry], status)));
    let checked = 0;
    for (const status of statuses) {
      if (status.coverage === 'unavailable') continue;
      if (status.source === 'blockers') blocked += status.counts?.blocked ?? 0;
      if (status.source === 'operational-health') risk += status.counts?.failure ?? 0;
      if (status.coverage === 'ready' && (!operational(status.source) || status.counts)) checked++;
    }
    const total = statuses.length + missing.length;
    if (!statuses.some((status) => status.coverage !== 'unavailable')) return prefix + unavailable;
    const at = format('clock', Date.parse(snapshot.observedAt));
    return (
      prefix +
      (checked === total && statuses.some((status) => operational(status.source))
        ? t('webDashboard.home.operations.checked', '{checked} of {total} sources checked at {at}', {
            checked,
            total,
            at,
          })
        : t('webDashboard.home.operations.partial', 'Partial coverage · {checked} of {total} sources checked.', {
            checked,
            total,
          }))
    );
  });
  const summary = [
    t('webDashboard.home.operations.completed', '{completed} completed', { completed }),
    t('webDashboard.home.operations.blocked', '{blocked} blocked', { blocked }),
    decisions === 1
      ? t('webDashboard.home.operations.oneDecision', '1 needs you')
      : t('webDashboard.home.operations.decisions', '{decisions} need you', { decisions }),
    risk === 1
      ? t('webDashboard.home.operations.oneRisk', '1 objective at risk')
      : t('webDashboard.home.operations.risk', '{risk} objectives at risk', { risk }),
  ].join(' · ');
  return { summary, coverage: lines.join(' ') || unavailable };
}

/**
 * Home's timeline, asks, summary and coverage from typed facts only: rail session summaries and
 * each host's Home read. Every row is the latest state of one session, task or run.
 */
export function homeActivity({
  now,
  sessions,
  hosts,
  showEarlier,
  operations = hosts.some((host) => host.contributions.some(({ data }) => operational(data.source))),
  place = t('webDashboard.home.onThisHost', 'on this host'),
}: {
  now: number;
  sessions: readonly HomeSessionInput[];
  hosts: readonly HomeHostRead[];
  showEarlier: boolean;
  operations?: boolean;
  /** Where one host's sources live, as the reader sees it: the phone says "on this computer". */
  place?: string;
}): HomeActivityModel {
  const today = startOfDay(now);
  // A row with `keep` stays in Today however old it is.
  const rows: (Dated<HomeActivityItem> & { keep?: true })[] = [];
  // Questions (rank 0) first, then failed setups.
  const asks: (Dated<HomeWaitingItem> & { rank: number })[] = [];
  let finished = 0;
  let running = 0;
  let approvals = 0;
  let sessionAsks = 0;
  let workflowAttention = 0;
  const several = hosts.length > 1;
  const hostTag = (label: string | undefined) => (several && label !== undefined ? { host: label } : {});

  for (const session of sessions) {
    const { id, entry } = session;
    if (entry.attach === 'refused') continue;
    const { summary } = entry;
    const updatedAt = Date.parse(summary.updatedAt) || 0;
    const actor = actorOf(session);
    const computer = hostTag(hosts.find((host) => host.hostId === splitHostId(id)?.hostId)?.label);
    const name = summary.name || t('webDashboard.home.untitled', 'Untitled');
    const live = summary.dormant !== true;
    const settledAt = summary.lastSettledAt === undefined ? Number.NaN : Date.parse(summary.lastSettledAt);
    const idle = summary.phase === 'idle' && summary.backgroundWorkActive !== true;
    // A settled session reached its latest state when it settled; `updatedAt` also moves on a resent summary.
    const at = idle && Number.isFinite(settledAt) ? settledAt : updatedAt;
    // Approvals are answered in their own card; Home counts them and keeps their session in sight.
    const pending = summary.pendingApprovalCount ?? 0;
    const pendingAsks = pendingAsksCount(summary.pendingAsks);
    approvals += pending;
    sessionAsks += pendingAsks;
    const outcome =
      pendingAsks > 0 && pending === 0 && !(summary.awaitingInput && summary.dormant !== true)
        ? t('webDashboard.home.needsYou', 'Needs you')
        : sentence(railSessionStatus(entry, now).status);
    rows.push({
      updatedAt: at,
      ...(pending > 0 || pendingAsks > 0 ? { keep: true as const } : {}),
      item: {
        id: `session:${id}`,
        at: homeTime(at, now),
        name,
        outcome,
        tone: sessionTone(entry),
        ...(actor === undefined ? {} : { actor }),
        ...(summary.git === undefined ? {} : { branch: summary.git.branch }),
        ...computer,
        target: { sessionId: id },
      },
    });
    if (live && !idle && summary.activity?.tone !== 'paused') running += 1;
    if (live && idle && settledAt >= today) finished += 1;
    if (!live) continue;
    if (summary.awaitingInput)
      asks.push({
        rank: 0,
        updatedAt,
        item: {
          id: `0:${id}`,
          name,
          detail: t('webDashboard.home.waitingForInput', 'Waiting for your input'),
          ...(actor === undefined ? {} : { actor }),
          ...computer,
          target: { sessionId: id },
        },
      });
    for (const setup of summary.pendingSetups ?? []) {
      if (setup.status !== 'failed' && setup.status !== 'interrupted') continue;
      asks.push({
        rank: 1,
        updatedAt: Date.parse(setup.createdAt) || 0,
        item: {
          id: `setup:${id}:${setup.id}`,
          name: setup.name,
          detail: t('webDashboard.home.setupStatus', 'Session setup {status}', { status: setup.status }),
          failed: setup.status === 'failed',
          ...computer,
          target: { sessionId: id },
        },
      });
    }
  }

  for (const host of hosts) {
    const snapshot = host.snapshot;
    if (snapshot === undefined) continue;
    for (const item of [...snapshot.items, ...(snapshot.recent ?? [])]) {
      if (operational(item.source)) continue;
      const contribution = contributionFor(host.contributions, item);
      if (contribution === undefined) continue;
      const updatedAt = Date.parse(item.updatedAt) || 0;
      const attention = ATTENTION_KINDS.includes(item.kind);
      const target: HomeTarget = {
        sessionId: item.sessionId,
        ...(contribution.data.destination === undefined ? {} : { destination: contribution.data.destination }),
      };
      const id = JSON.stringify([host.hostId ?? '', item.source, item.workspaceId ?? '', item.id]);
      rows.push({
        updatedAt,
        ...(attention ? { keep: true as const } : {}),
        item: {
          id,
          at: homeTime(updatedAt, now),
          name: item.title,
          // A running item's detail is its current tool, which goes stale between Home reads.
          outcome:
            attention && item.detail
              ? t('webDashboard.home.outcomeDetail', '{outcome}: {detail}', {
                  outcome: kindOutcome(item.kind),
                  detail: item.detail,
                })
              : kindOutcome(item.kind),
          tone: KIND_TONE[item.kind],
          ...(contribution.icon === undefined ? {} : { icon: contribution.icon }),
          source: contribution.data.label,
          ...hostTag(host.label),
          target,
        },
      });
      if (item.kind === 'running') running += 1;
      if (item.kind === 'completed' && updatedAt >= today) finished += 1;
      if (item.kind === 'paused' || item.kind === 'failure' || item.kind === 'blocked') workflowAttention += 1;
      // Only a question is the person's to answer; a failed, blocked or paused item is Po's work and stays in Today.
      if (item.kind === 'decision')
        asks.push({
          rank: 0,
          updatedAt,
          item: {
            id,
            name: item.title,
            detail: [contribution.data.label, item.detail ?? kindOutcome(item.kind)].join(' · '),
            ...hostTag(host.label),
            target,
          },
        });
    }
  }

  rows.sort((a, b) => b.updatedAt - a.updatedAt || a.item.id.localeCompare(b.item.id));
  asks.sort((a, b) => a.rank - b.rank || b.updatedAt - a.updatedAt || a.item.id.localeCompare(b.item.id));
  const todays = rows.filter((row) => row.updatedAt >= today || row.keep === true);
  const shown = showEarlier ? rows.slice(0, Math.max(EARLIER_LIMIT, todays.length)) : todays;

  const attentionParts: string[] = [];
  if (approvals > 0) {
    attentionParts.push(
      approvals === 1
        ? t('webDashboard.home.unit.approvalOne', '1 approval')
        : t('webDashboard.home.unit.approvalMany', '{count} approvals', { count: approvals }),
    );
  }
  if (sessionAsks > 0) {
    attentionParts.push(
      sessionAsks === 1
        ? t('webDashboard.home.unit.needsYouOne', '1 item')
        : t('webDashboard.home.unit.needsYouMany', '{count} items', { count: sessionAsks }),
    );
  }
  if (asks.length > 0) {
    attentionParts.push(
      asks.length === 1
        ? t('webDashboard.home.unit.questionOne', '1 question')
        : t('webDashboard.home.unit.questionMany', '{count} questions', { count: asks.length }),
    );
  }
  if (workflowAttention > 0) {
    attentionParts.push(
      workflowAttention === 1
        ? t('webDashboard.home.unit.workflowOne', '1 workflow item')
        : t('webDashboard.home.unit.workflowMany', '{count} workflow items', { count: workflowAttention }),
    );
  }
  const hasPartialCoverage = hosts.some(
    (host) =>
      host.error !== undefined ||
      (host.snapshot?.sources.some(
        (status) => contributionFor(host.contributions, status) !== undefined && status.coverage !== 'ready',
      ) ??
        false),
  );
  const partialSuffix = hasPartialCoverage
    ? ` ${t('webDashboard.home.summary.partialCoverage', 'Some sources could not be fully checked.')}`
    : '';
  const summary =
    rows.length === 0
      ? `${t('webDashboard.home.summary.empty', 'Start a session and Po will keep track of it here.')}${partialSuffix}`
      : `${
          finished > 0
            ? t('webDashboard.home.summary.finished', 'Po finished {things} today.', { things: things(finished) })
            : running > 0
              ? t('webDashboard.home.summary.running', 'Po is working on {things}.', { things: things(running) })
              : t('webDashboard.home.summary.inHand', 'Po has things in hand.')
        } ${
          attentionParts.length === 0
            ? t('webDashboard.home.summary.nothingWaiting', 'Nothing needs you right now.')
            : t('webDashboard.home.summary.waiting', '{things} would like your eye, whenever you are ready.', {
                things: sentence(list(attentionParts)),
              })
        }${partialSuffix}`;
  const lines = hosts.flatMap((host) => {
    const line = coverageLine(host, several, place);
    return line === undefined ? [] : [line];
  });

  return {
    operations,
    summary,
    activity: shown.map((row) => row.item),
    earlier: !showEarlier && rows.length > todays.length,
    waiting: asks.map(({ item, updatedAt }) => ({
      ...item,
      ...(updatedAt > 0 ? { waited: formatRunDuration(Math.max(0, now - updatedAt)) } : {}),
    })),
    coverage: [t('webDashboard.home.coverage.latestState', 'Each item shows its latest state.'), ...lines].join(' '),
    ...(operations ? operationsSummary(hosts, finished, approvals + sessionAsks + asks.length) : {}),
  };
}

/** One page of `rows`. Rows come and go live, so a page past the end shows the last one. */
export function pageOf<T>(
  rows: readonly T[],
  requestedPage: number,
  size: number,
): { page: number; pages: number; first: number; shown: T[] } {
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const page = Math.min(requestedPage, pages - 1);
  const first = page * size;
  return { page, pages, first, shown: rows.slice(first, first + size) };
}
