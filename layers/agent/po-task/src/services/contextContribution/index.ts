import type { PoContextContribution } from '@agimon-ai/po-core/contextContributions';

import type { Task } from '../../models/task';
import { activeOrder } from '../../models/taskGraph';
import { formatTimeboxSummary } from '../taskResult';

export const TASK_CONTEXT_CONTRIBUTION_SOURCE = '@agimon-ai/po-task';
export const TASK_CONTEXT_CONTRIBUTION_ID = 'active-tasks';
export const TASK_CONTEXT_CONTRIBUTION_LABEL = 'Active tasks';
export const TASK_CONTEXT_CONTRIBUTION_ORDER = 100;

export interface TaskContextSnapshot {
  readonly id: number;
  /** list only: pending with no open blockers. */
  readonly ready?: boolean;
  /** list only: pending whose open blockers are all working or ready. */
  readonly next?: true;
  /** list only: open tasks downstream of this one, when any. */
  readonly unblocksCount?: number;
  readonly moreBlockers?: number;
  readonly status: Task['status'];
  readonly subject: string;
  readonly activeForm?: string;
  readonly owner?: string;
  /** Only blockers still open; completed and deleted ones no longer block. */
  readonly blockedBy?: readonly number[];
  /** Open blockers that failed, so the dependent is stuck until someone retries them. */
  readonly failedBlockers?: readonly number[];
  /** Clock-free timebox summary, such as `timebox 2h` or `standing 3 per 1d, 41 runs, last ...`. */
  readonly timebox?: string;
  readonly delegation?: {
    readonly agent: string;
    readonly state: NonNullable<Task['delegation']>['state'];
    readonly error?: string;
  };
}

export function activeTaskSnapshots(tasks: readonly Task[], now: number = Date.now()): TaskContextSnapshot[] {
  const graph = activeOrder(tasks, now);
  return project(graph, graph.byId, graph.ids, now);
}
function project(
  graph: ReturnType<typeof activeOrder>,
  lookup: ReadonlyMap<number, Task>,
  ids: number[],
  now: number,
  frontier = false,
): TaskContextSnapshot[] {
  return ids.map((id) => {
    const task = lookup.get(id)!;
    const blockers = graph.dependencies.get(id) ?? [];
    const meta = graph.meta.get(id);
    const blockedBy = blockers.slice(0, 8);
    const failedBlockers = blockers.filter((id) => graph.byId.get(id)?.status === 'failed').slice(0, 8);
    return {
      id: task.id,
      ...(frontier ? { ready: meta?.ready ?? false } : {}),
      ...(frontier && meta?.next ? { next: true as const } : {}),
      ...(frontier && meta?.unblocksCount ? { unblocksCount: meta.unblocksCount } : {}),
      status: task.status,
      subject: task.subject.slice(0, 180),
      ...(blockers.length > 8 ? { moreBlockers: blockers.length - 8 } : {}),
      ...(task.activeForm ? { activeForm: task.activeForm.slice(0, 120) } : {}),
      ...(task.owner ? { owner: task.owner.slice(0, 120) } : {}),
      ...(blockedBy.length ? { blockedBy } : {}),
      ...(failedBlockers.length ? { failedBlockers } : {}),
      ...(task.timebox ? { timebox: formatTimeboxSummary(task, now) } : {}),
      ...(task.delegation
        ? {
            delegation: {
              agent: task.delegation.agent.slice(0, 120),
              state: task.delegation.state,
              ...(task.delegation.result?.error ? { error: task.delegation.result.error.slice(0, 120) } : {}),
            },
          }
        : {}),
    };
  });
}

export function formatTaskSnapshots(tasks: readonly TaskContextSnapshot[]): string {
  if (tasks.length === 0) return '(no active tasks)';
  return tasks
    .map((task) => {
      const details = [
        task.timebox,
        task.moreBlockers ? '+' + task.moreBlockers + ' other blockers' : undefined,
        task.activeForm ? `active: ${task.activeForm}` : undefined,
        task.owner ? `owner: ${task.owner}` : undefined,
        task.blockedBy?.length ? `blocked by: ${task.blockedBy.join(', ')}` : undefined,
        task.failedBlockers?.length
          ? `(blocked by failed ${task.failedBlockers.map((id) => `#${id}`).join(', ')})`
          : undefined,
        task.delegation ? `delegation: ${task.delegation.agent} (${task.delegation.state})` : undefined,
        task.delegation?.error ? `error: ${task.delegation.error}` : undefined,
      ].filter((value): value is string => Boolean(value));
      return `- #${task.id} [${task.status}] ${task.subject}${details.length > 0 ? ` | ${details.join(' | ')}` : ''}`;
    })
    .join('\n');
}

const PAGE = 10;
const LIST_PAGE = 15;
const MAX_PAGE = 50;
const TTL = 15 * 60_000;

export interface ActivePageOptions {
  action?: 'active' | 'list';
  limit?: number;
  status?: Task['status'];
  includeCompleted?: boolean;
  includeDeleted?: boolean;
  ready?: boolean;
}

const newestFirst = (a: Task, b: Task) =>
  (b.updatedAt ?? b.createdAt ?? '').localeCompare(a.updatedAt ?? a.createdAt ?? '') || b.id - a.id;

/** The single paging engine behind active, list, the context block and the Tasks panel. */
export class ActivePages {
  constructor(private readonly size = PAGE) {}
  private readonly snapshots = new Map<
    string,
    { at: number; ids: number[]; signature: string; size: number; filterKey: string }
  >();
  clear() {
    this.snapshots.clear();
  }
  page(tasks: readonly Task[], continuation?: string, now = Date.now(), options: ActivePageOptions = {}): ActivePage {
    const action = options.action ?? 'active';
    const size = Math.min(
      MAX_PAGE,
      Math.max(1, Math.trunc(options.limit ?? (action === 'list' ? LIST_PAGE : this.size))),
    );
    const filter =
      action === 'list'
        ? {
            status: options.status,
            includeCompleted: options.includeCompleted === true,
            includeDeleted: options.includeDeleted === true,
            ready: options.ready === true,
          }
        : {};
    const filterKey = JSON.stringify([action, filter]);
    const [handle = '', cursor = '1'] = continuation?.split(':') ?? [];
    const saved = this.snapshots.get(handle);
    const valid =
      saved && now >= saved.at && now - saved.at < TTL && saved.size === size && saved.filterKey === filterKey;
    const at = valid ? saved.at : now;
    const graph = activeOrder(tasks, at);
    const lookup = new Map(tasks.map((t) => [t.id, t]));
    let ids = graph.ids;
    let completedHidden = tasks.filter((t) => t.status === 'completed').length;
    if (action === 'list') {
      const status = options.status;
      const completed = tasks.filter((t) => t.status === 'completed').sort(newestFirst);
      const deleted = tasks.filter((t) => t.status === 'deleted').sort(newestFirst);
      if (status === 'completed' || status === 'deleted')
        ids = (status === 'completed' ? completed : deleted).map((t) => t.id);
      else {
        if (status) ids = ids.filter((id) => graph.byId.get(id)!.status === status);
        if (options.ready) ids = ids.filter((id) => graph.meta.get(id)!.ready);
        if (options.includeCompleted && !status && !options.ready) ids = [...ids, ...completed.map((t) => t.id)];
        if (options.includeDeleted && !status && !options.ready) ids = [...ids, ...deleted.map((t) => t.id)];
      }
      if (ids.some((id) => lookup.get(id)!.status === 'completed')) completedHidden = 0;
    }
    const signature = JSON.stringify(
      ids.map((id) => {
        const t = lookup.get(id)!;
        return [
          id,
          t.status,
          t.subject,
          t.activeForm,
          t.owner,
          t.timebox,
          t.runs,
          t.metadata?.['focus'],
          t.delegation?.state,
          t.delegation?.agent,
          t.delegation?.result?.error,
          t.status === 'completed' || t.status === 'deleted' ? t.updatedAt : undefined,
          graph.dependencies.get(id),
        ];
      }),
    );
    const total = ids.length;
    const pages = Math.max(1, Math.ceil(total / size));
    const continued =
      valid &&
      saved.signature === signature &&
      Number.isInteger(+cursor) &&
      +cursor >= 1 &&
      +cursor <= pages &&
      continuation === handle + ':' + cursor;
    if (continuation && !continued) return { ...this.page(tasks, undefined, now, options), refreshed: true };
    let key = continued ? handle : '';
    if (!key && pages > 1) {
      for (const [k, v] of this.snapshots)
        if (
          v.signature === signature &&
          v.size === size &&
          v.filterKey === filterKey &&
          now - v.at < TTL &&
          now >= v.at
        ) {
          key = k;
          break;
        }
      if (!key) {
        key = 'a' + crypto.randomUUID().slice(0, 12);
        if (this.snapshots.size >= 8) this.snapshots.delete(this.snapshots.keys().next().value!);
        this.snapshots.set(key, { at, ids, signature, size, filterKey });
      }
    }
    const page = continued ? +cursor : 1;
    const shownIds = (continued ? saved.ids : ids).slice((page - 1) * size, page * size);
    let working = 0;
    let ready = 0;
    let next = 0;
    for (const meta of graph.meta.values()) {
      if (meta.tier === 0) working++;
      if (meta.ready) ready++;
      if (meta.next) next++;
    }
    const common = {
      total,
      page,
      pages,
      shown: shownIds.length,
      blocked: [...graph.dependencies.values()].filter((x) => x.length).length,
      due: graph.due.size,
      satisfied: graph.satisfied.size,
      frontier: { working, ready, next },
      tasks: project(graph, lookup, shownIds, at, action === 'list'),
      ...(page < pages ? { continuation: key + ':' + (page + 1) } : {}),
      ...(page > 1 ? { previous: key + ':' + (page - 1) } : {}),
    };
    const omitted = total - shownIds.length;
    return action === 'list'
      ? { action, ...common, limit: size, omitted, completedHidden }
      : { action, ...common, offPage: omitted, ...(completedHidden ? { completedHidden } : {}) };
  }
}
interface ActivePageCommon {
  total: number;
  page: number;
  pages: number;
  shown: number;
  blocked: number;
  due: number;
  satisfied: number;
  /** Open work by frontier tier: in progress, ready, and immediate next dependents. */
  frontier: { working: number; ready: number; next: number };
  tasks: TaskContextSnapshot[];
  continuation?: string;
  previous?: string;
  refreshed?: boolean;
}
export type ActivePage =
  | (ActivePageCommon & { action: 'active'; offPage: number; completedHidden?: number })
  | (ActivePageCommon & { action: 'list'; limit: number; omitted: number; completedHidden: number });

export function createTaskContextContribution(
  readTasks: () => readonly Task[],
  now: () => number = Date.now,
  pages = new ActivePages(),
): PoContextContribution {
  const render = () => {
    const p = pages.page(readTasks(), undefined, now());
    const body = formatTaskSnapshots(p.tasks);
    if (!p.total || p.action !== 'active') return undefined;
    return [
      [
        p.total + ' active',
        'page 1/' + p.pages,
        p.shown + ' shown',
        p.offPage + ' off-page',
        p.frontier.working + ' working',
        p.frontier.ready + ' ready',
        p.frontier.next + ' next',
        p.blocked + ' blocked',
        p.due + ' due',
        p.satisfied + ' satisfied',
        ...(p.completedHidden ? [p.completedHidden + ' completed hidden'] : []),
      ].join(' · '),
      body,
      ...(p.continuation ? ['Next: tasks.active({continuation: "' + p.continuation + '"})'] : []),
    ].join('\n');
  };
  return Object.freeze({
    source: TASK_CONTEXT_CONTRIBUTION_SOURCE,
    id: TASK_CONTEXT_CONTRIBUTION_ID,
    label: TASK_CONTEXT_CONTRIBUTION_LABEL,
    order: TASK_CONTEXT_CONTRIBUTION_ORDER,
    snapshot: () => render() ?? '(no active tasks)',
    unstable_prompt: render,
  });
}
