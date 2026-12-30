import type { WebTemplateRailSession } from '../../types/template';

/** The provenance a workflow step's session row carries; matches the hub's workflow step provenance. */
const STEP_PROVENANCE = 'workflow';
const WORKFLOW_SESSION_PROVENANCE = 'workflow-session';

export type RailWorkState = 'waiting' | 'failed' | 'running' | 'paused' | 'quiet';

/** One job drawn under its workflow. */
export interface RailWorkChild<T> {
  readonly key: string;
  readonly name: string;
  readonly session: T;
}

/** One row under a session: a workflow with its current step and spawned jobs, or a sub session. */
export interface RailWorkEntry<T> {
  readonly key: string;
  readonly kind: 'workflow' | 'session';
  readonly name: string;
  /** The session the row opens. */
  readonly session: T;
  readonly state: RailWorkState;
  /** The session that explains `state`: the one waiting, failed or running longest. */
  readonly status: T;
  /** The step a workflow is on, while one job of its own is open. */
  readonly current?: string;
  readonly children: readonly RailWorkChild<T>[];
  /** No session is open for this run, so the row opens the one that launched it and offers no session menu. */
  readonly run?: true;
  /** It belongs to the sub session above it rather than to the owner itself. */
  readonly within: boolean;
}

/** Everything folded under one top-level session behind its single toggle. */
export interface RailWork<T> {
  readonly entries: readonly RailWorkEntry<T>[];
  readonly workflows: number;
  readonly subSessions: number;
  /** How many entries, not steps, are in each state. */
  readonly running: number;
  readonly waiting: number;
  readonly failed: number;
  /** The open session is one of these, so a closed toggle still marks where the person is. */
  readonly active: boolean;
}

export function railWorkState(session: WebTemplateRailSession): RailWorkState {
  // A failed workflow also counts as waiting on the person; the failure is what they need to read.
  if (session.statusTone === 'failed') return 'failed';
  if (session.awaitingInput || (session.waitingCount ?? 0) > 0 || session.statusTone === 'waiting') return 'waiting';
  if (session.status.startsWith('failed') || session.status.includes(' failed')) return 'failed';
  if (session.statusTone === 'paused') return 'paused';
  return (session.running ?? (session.statusTone === 'running' || session.status.startsWith('running')))
    ? 'running'
    : 'quiet';
}

type Run = NonNullable<WebTemplateRailSession['workflows']>[number];

/** States in which work is still going. */
const LIVE: readonly RailWorkState[] = ['waiting', 'running', 'paused'];

const URGENCY: readonly RailWorkState[] = ['waiting', 'failed', 'running', 'paused', 'quiet'];

/** A run as the rail reads a session, for one whose steps cannot say what state it is in. */
function runStatus<T extends WebTemplateRailSession>(host: T, { name, state }: Run): T {
  const { clock: _clock, waitingCount: _waiting, ...rest } = host;
  return {
    ...rest,
    name,
    status: state,
    statusTone: state,
    running: state === 'running',
    awaitingInput: state === 'waiting',
    active: false,
  } as T;
}

/** The member that speaks for a group: the most urgent, and among those the one that has been at it longest. */
function spokesman<T extends WebTemplateRailSession>(members: readonly T[]): T {
  return members.reduce((best, next) => {
    const gap = URGENCY.indexOf(railWorkState(next)) - URGENCY.indexOf(railWorkState(best));
    if (gap !== 0) return gap < 0 ? next : best;
    return (next.clock?.since ?? Infinity) < (best.clock?.since ?? Infinity) ? next : best;
  });
}

const jobLabel = (session: WebTemplateRailSession): string => session.workflowStep?.job || session.name;
const stepLabel = (session: WebTemplateRailSession): string => session.workflowStep?.step || jobLabel(session);

/**
 * The rail as top-level sessions, each with the workflows and sub sessions under it.
 *
 * Every descendant folds under its topmost listed ancestor, so a session has one toggle and nothing inside the
 * list folds again. Steps group by run: a workflow's own session collects the steps below it, and any other run
 * is one entry of its own. A step from an older host names no run, so it is listed as a sub session.
 *
 * Only a workflow that is still going is listed: one that failed or finished is in the session's Workflows tab.
 *
 * What is open is the caller's to keep: nothing here reveals a row, so a closed toggle hides every one of them
 * and the counts say what is inside.
 */
export function railWork<T extends WebTemplateRailSession>(
  sessions: readonly T[],
): {
  /** Top-level rows, in rail order. */
  sessions: T[];
  work: ReadonlyMap<string, RailWork<T>>;
  ownerOf: ReadonlyMap<string, string>;
} {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  /** Listed ancestors, nearest first. A cycle has no top, so its sessions stay top-level rather than vanish. */
  const ancestors = (session: T): T[] => {
    const chain: T[] = [];
    const seen = new Set([session.id]);
    for (let at = session.parentId; at !== undefined;) {
      if (seen.has(at)) return [];
      const node = byId.get(at);
      if (node === undefined) break;
      seen.add(at);
      chain.push(node);
      at = node.parentId;
    }
    return chain;
  };

  interface Group {
    key: string;
    /** The sub session or workflow session this entry sits under; the owner when it is the owner's own. */
    under: string;
    row?: T;
    steps: T[];
    /** The run as its launcher reports it, and that launcher. */
    run?: { host: T; info: Run };
  }
  const groups = new Map<string, Map<string, Group>>();
  const ownerOf = new Map<string, string>();
  const rows: T[] = [];
  for (const session of sessions) {
    const chain = ancestors(session);
    const owner = chain.at(-1);
    if (owner === undefined) {
      rows.push(session);
      continue;
    }
    ownerOf.set(session.id, owner.id);
    const own = groups.get(owner.id) ?? new Map<string, Group>();
    groups.set(owner.id, own);
    const host = chain.find((node) => node.provenance !== STEP_PROVENANCE) ?? owner;
    const run = session.provenance === STEP_PROVENANCE ? session.workflowStep?.runId : undefined;
    if (run === undefined) {
      const existing = own.get(session.id);
      if (existing) Object.assign(existing, { row: session, under: host.id });
      else own.set(session.id, { key: session.id, under: host.id, row: session, steps: [] });
      continue;
    }
    // A workflow's own session is its row; it may be listed after a step, so make the group either way.
    const hosted = host !== owner && host.provenance === WORKFLOW_SESSION_PROVENANCE;
    const key = hosted ? host.id : `${host.id}/${run}`;
    const group = own.get(key) ?? { key, under: host.id, steps: [] };
    own.set(key, group);
    group.steps.push(session);
  }

  // A workflow with its own row reports its run there, so its launcher does not list it again.
  const covered = new Set<string>();
  for (const session of sessions) {
    const owner = ownerOf.get(session.id);
    if (owner === undefined || session.provenance !== WORKFLOW_SESSION_PROVENANCE) continue;
    for (const info of session.workflows ?? []) {
      covered.add(info.runId);
      const group = groups.get(owner)?.get(session.id);
      if (group && LIVE.includes(info.state)) group.run ??= { host: session, info };
    }
  }
  for (const host of sessions) {
    const owner = ownerOf.get(host.id) ?? host.id;
    for (const info of host.workflows ?? []) {
      // An earlier host also sends failed runs.
      if (covered.has(info.runId) || !LIVE.includes(info.state)) continue;
      covered.add(info.runId);
      const own = groups.get(owner) ?? new Map<string, Group>();
      groups.set(owner, own);
      const stepped = [...own.values()].find(({ steps }) =>
        steps.some(({ workflowStep }) => workflowStep?.runId === info.runId),
      );
      if (stepped) stepped.run = { host, info };
      else {
        const key = `${host.id}/${info.runId}`;
        own.set(key, { key, under: host.id, steps: [], run: { host, info } });
      }
    }
  }

  const work = new Map<string, RailWork<T>>();
  for (const [owner, own] of groups) {
    const live = (session: T) => LIVE.includes(railWorkState(session));
    const isWorkflow = ({ row, steps, run }: Group) =>
      run !== undefined || steps.length > 0 || row?.provenance === WORKFLOW_SESSION_PROVENANCE;
    // A workflow's own session raises the same attention for a failed run as for a question, so only its tone tells.
    const going = ({ row, steps, run }: Group) =>
      run !== undefined ||
      steps.some(live) ||
      (row !== undefined && (row.running === true || LIVE.includes(row.statusTone as RailWorkState)));
    const shown = [...own.values()].filter((group) => !isWorkflow(group) || going(group));
    const kept = new Set([owner, ...shown.map(({ key }) => key)]);
    // Work below a workflow that is no longer listed moves up to what that workflow sat under.
    const listedUnder = (under: string): string => {
      let at = under;
      while (!kept.has(at)) at = own.get(at)?.under ?? owner;
      return at;
    };
    if (shown.length === 0) continue;
    const all = shown.map(({ key, under: parent, row, steps, run }): RailWorkEntry<T> & { under: string } => {
      const under = listedUnder(parent);
      const reported = run && runStatus(run.host, run.info);
      if (reported && row === undefined && steps.length === 0)
        return {
          key,
          under,
          kind: 'workflow',
          name: run.info.name,
          session: run.host,
          state: railWorkState(reported),
          status: reported,
          ...(run.info.job === undefined ? {} : { current: run.info.job }),
          children: [],
          run: true,
          within: under !== owner,
        };
      // A workflow's own session speaks only when it needs someone; otherwise its steps say what is going on.
      const urgent = row !== undefined && railWorkState(row) === 'waiting';
      const members = row !== undefined && (urgent || steps.length === 0) ? [row, ...steps] : steps;
      // A run goes on while its step sessions are quiet between steps, or after one of them failed.
      const active = members.filter(live);
      const status = spokesman(
        reported && (active.length === 0 || railWorkState(reported) === 'waiting')
          ? [...active, reported]
          : active.length > 0
            ? active
            : members,
      );
      const jobs = steps.filter((step) => step.workflowStep?.parentJob === undefined);
      const spawned = steps.filter((step) => step.workflowStep?.parentJob !== undefined);
      // One open job is the workflow's current step. Several run side by side, so each gets its own line.
      const lead = jobs.length === 1 ? jobs[0] : undefined;
      const listed = lead
        ? spawned
        : jobs.flatMap((job) => [
            job,
            ...spawned.filter((step) => step.workflowStep?.parentJob === job.workflowStep?.job),
          ]);
      const orphans = lead ? [] : spawned.filter((step) => !listed.includes(step));
      return {
        key,
        under,
        kind: steps.length > 0 || row?.provenance === WORKFLOW_SESSION_PROVENANCE ? 'workflow' : 'session',
        name: row?.name || steps[0]?.workflowStep?.workflow || '',
        session: row ?? lead ?? spokesman(steps),
        state: railWorkState(status),
        status,
        ...(lead ? { current: stepLabel(lead) } : {}),
        children: [...listed, ...orphans].map((session) => ({ key: session.id, name: jobLabel(session), session })),
        within: under !== owner && under !== key,
      };
    });
    // A sub session keeps its own work right under it. Workflows come first, and one that waits leads.
    const rank = (entry: RailWorkEntry<T>) => (entry.kind === 'workflow' ? 0 : 2) + (entry.state === 'waiting' ? 0 : 1);
    const top = all.filter((entry) => !entry.within).sort((a, b) => rank(a) - rank(b));
    const below = (key: string): typeof all =>
      all.filter((entry) => entry.within && entry.under === key).flatMap((entry) => [entry, ...below(entry.key)]);
    const entries = top.flatMap((entry) => [entry, ...below(entry.key)]);
    const count = (test: (entry: RailWorkEntry<T>) => boolean) => entries.filter(test).length;
    const workflows = count((entry) => entry.kind === 'workflow');
    work.set(owner, {
      entries,
      workflows,
      subSessions: entries.length - workflows,
      running: count((entry) => entry.state === 'running'),
      waiting: count((entry) => entry.state === 'waiting'),
      failed: count((entry) => entry.state === 'failed'),
      active: shown.some(({ row, steps }) => row?.active === true || steps.some((step) => step.active)),
    });
  }
  return { sessions: rows, work, ownerOf };
}
