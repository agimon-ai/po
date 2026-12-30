import { TaskError } from '../dataTypes/taskErrors';
import type { Task, TaskDocument, TaskStatus } from './task';
import { localDay, safeZone } from './timebox';

export interface TaskSearch {
  date?: string;
  query?: string;
  owner?: string;
  status?: TaskStatus;
  ready?: boolean;
  continuation?: string;
}

interface Position {
  id: number;
  at: number;
}

export type TaskSearchPage = Awaited<ReturnType<typeof searchTasks>>;

export interface TaskSearchHit {
  id: number;
  subject: string;
  status: TaskStatus;
  ready: boolean;
  at: string;
}

function compare(a: Position, b: Position): number {
  return b.at - a.at || a.id - b.id;
}

/** Per store. Only positions are cached: replacement files can reuse a revision or timestamp. */
export class TaskDayIndex {
  private zone?: string;
  private times = new Map<number, number>();
  private days = new Map<string, Position[]>();

  lookup(tasks: readonly Task[], zone: string, date: string): readonly Position[] {
    const times = new Map<number, number>();
    let changed = this.zone !== zone;
    for (const task of tasks) {
      let at = Date.parse(task.updatedAt ?? '');
      if (!Number.isFinite(at)) at = Date.parse(task.createdAt ?? '');
      if (!Number.isFinite(at)) continue;
      times.set(task.id, at);
      if (this.times.get(task.id) !== at) changed = true;
    }
    if (changed || times.size !== this.times.size) {
      const formatter = new Intl.DateTimeFormat('sv-SE', {
        timeZone: zone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      });
      const days = new Map<string, Position[]>();
      for (const [id, at] of times) {
        const key = formatter.format(at);
        const rows = days.get(key) ?? [];
        rows.push({ id, at });
        days.set(key, rows);
      }
      for (const rows of days.values()) rows.sort(compare);
      this.days = days;
      this.times = times;
      this.zone = zone;
    }
    return this.days.get(date) ?? [];
  }
}

const INVALID_CURSOR =
  'Invalid search continuation. Repeat the same filters on the same board and time zone, or refresh without continuation.';

/** Match every current row, but only project subjects until the response budget is spent. */
export async function searchTasks(
  document: TaskDocument,
  index: TaskDayIndex,
  filter: TaskSearch,
  timeZone: string | undefined,
  checksum: (payload: string) => Promise<string>,
) {
  const zone = safeZone(timeZone);
  const cursor = filter.continuation?.match(/^s1:(\d{4}-\d{2}-\d{2}):(\d+):(-?\d+):(\d+):([a-f0-9]{64})$/);
  if (filter.continuation !== undefined && !cursor)
    throw new TaskError({ code: 'invalid_input', message: INVALID_CURSOR });
  const date = filter.date ?? cursor?.[1] ?? localDay(Date.now(), zone);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date
  ) {
    throw new TaskError({ code: 'invalid_input', message: 'Search date must be a valid local YYYY-MM-DD.' });
  }
  const startRev = cursor ? Number(cursor[2]) : document.rev;
  const query = filter.query?.toLowerCase() ?? '';
  const token = async ({ at, id }: Position) => {
    const key = ['s1', date, startRev, at, id].join(':');
    return key + ':' + (await checksum(JSON.stringify([key, zone, query, filter.status, filter.owner, filter.ready])));
  };
  const after = cursor && { at: Number(cursor[3]), id: Number(cursor[4]) };
  if (after && (await token(after)) !== filter.continuation)
    throw new TaskError({ code: 'invalid_input', message: INVALID_CURSOR });

  const byId = new Map(document.tasks.map((task) => [task.id, task]));
  const tasks: TaskSearchHit[] = [];
  let total = 0;
  let omitted = 0;
  let last: Position | undefined;
  // Leave room under the 16k tool detail budget for metadata, the fixed-size cursor and transport formatting.
  let remaining = 12_000;
  const encoder = new TextEncoder();
  for (const position of index.lookup(document.tasks, zone, date)) {
    const task = byId.get(position.id)!;
    if (filter.status !== undefined && task.status !== filter.status) continue;
    if (filter.owner !== undefined && task.owner !== filter.owner) continue;
    if (query && !task.subject.toLowerCase().includes(query) && !task.description?.toLowerCase().includes(query))
      continue;
    const ready =
      task.status === 'pending' &&
      !task.blockedBy?.some((id) => {
        const blocker = byId.get(id);
        return blocker && blocker.status !== 'completed' && blocker.status !== 'deleted';
      });
    if (filter.ready !== undefined && filter.ready !== ready) continue;
    total++;
    if (after && compare(position, after) <= 0) continue;
    if (omitted) {
      omitted++;
      continue;
    }
    const subject = task.subject.length > 240 ? task.subject.slice(0, 239) + '…' : task.subject;
    const hit = { id: task.id, subject, status: task.status, ready, at: new Date(position.at).toISOString() };
    remaining -= encoder.encode(JSON.stringify(hit)).length + 1;
    if (remaining < 0 && tasks.length) {
      omitted++;
      continue;
    }
    tasks.push(hit);
    last = position;
  }
  return {
    action: 'search' as const,
    date,
    zone,
    rev: document.rev,
    total,
    tasks,
    omitted,
    changed: startRev !== document.rev,
    ...(startRev !== document.rev
      ? { refresh: 'Board changed. Repeat without continuation to include newer rows.' }
      : {}),
    ...(omitted && last ? { continuation: await token(last) } : {}),
  };
}
