import type { ApiTransport, SessionFrameSender, SessionStore } from '@agimon-ai/po-core/web';

import {
  TASKS_CHANNEL_TYPE,
  type TaskReadError,
  type TaskReadDetail,
  type TaskReadPage,
  type TaskReadGroup,
  type TaskRelationDirection,
} from '../../../../../../types/webTasks';
import {
  failTaskRead,
  startTaskRead,
  isCount,
  isRecord,
  parseTask,
  validSummary,
  type TasksSession,
} from './tasksModel';

const READ_TIMEOUT_MS = 10000;
const CACHE_LIMIT = 32;
type Failure = { error: TaskReadError };
const unavailable: Failure = { error: 'unavailable' };

export function parseRead(value: unknown, id?: number): TaskReadPage | TaskReadDetail | Failure {
  if (!isRecord(value)) return unavailable;
  const { error, generation, rev, items, next, total, blockerCount, dependantCount } = value;
  if (error === 'invalid' || error === 'missing' || error === 'stale_cursor') return { error };
  if (typeof generation !== 'string' || !isCount(rev)) return unavailable;
  if (id !== undefined) {
    const task = parseTask(value.task);
    return task?.id === id && isCount(blockerCount) && isCount(dependantCount)
      ? { generation, rev, task, blockerCount, dependantCount }
      : unavailable;
  }
  if (
    !Array.isArray(items) ||
    items.length > 50 ||
    (next !== undefined && typeof next !== 'string') ||
    (total !== undefined && !isCount(total))
  )
    return unavailable;
  const { summary } = value;
  if (summary !== undefined && !validSummary(summary)) return unavailable;
  const parsed = items.map(parseTask);
  if (!parsed.every((task) => task !== null)) return unavailable;
  return { generation, rev, items: parsed, next, total, ...(summary && { summary }) };
}

/** One mounted session. Dispose on unmount or before switching the selected session. */
export function taskQueries(
  tasks: SessionStore<TasksSession>,
  sessionId: string,
  root: () => string,
  transport?: ApiTransport,
) {
  const select = () => tasks.select(tasks.store.state, sessionId);
  let snapshot = select();
  let disposed = false;
  const cache = new Map<
    string,
    { controller: AbortController; result: Promise<TaskReadPage | TaskReadDetail | Failure> }
  >();
  function clear() {
    for (const entry of cache.values()) entry.controller.abort();
    cache.clear();
  }
  const subscription = tasks.store.subscribe(() => {
    const next = select();
    if (snapshot.generation !== next.generation || snapshot.rev !== next.rev || !next.capabilities) clear();
    snapshot = next;
  });
  function query(path: string, id?: number) {
    if (disposed || !snapshot.capabilities || !snapshot.generation) return Promise.resolve(unavailable);
    const cached = cache.get(path);
    if (cached) return cached.result;
    if (cache.size >= CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) {
        cache.get(oldest)?.controller.abort();
        cache.delete(oldest);
      }
    }
    const controller = new AbortController();
    async function load() {
      try {
        if (!transport) return unavailable;
        const response = await transport(root() + '/tasks' + path, {
          method: 'GET',
          signal: controller.signal as RequestInit['signal'],
        });
        const data = parseRead(await response.json(), id);
        if (controller.signal.aborted) return unavailable;
        if ('error' in data) return data;
        if (!response.ok || data.generation !== snapshot.generation || data.rev !== snapshot.rev) return unavailable;
        return data;
      } catch {
        return unavailable;
      }
    }
    const result = load().then((data) => {
      if ('error' in data && cache.get(path)?.controller === controller) cache.delete(path);
      return data;
    });
    cache.set(path, { controller, result });
    return result;
  }
  function page(path: string, cursor?: string, limit = 20) {
    const suffix = cursor === undefined ? '' : '&cursor=' + encodeURIComponent(cursor);
    return query(path + suffix + '&limit=' + limit) as Promise<TaskReadPage | Failure>;
  }
  return {
    list: (group: TaskReadGroup, cursor?: string, limit?: number) => page('?group=' + group, cursor, limit),
    detail: (id: number) => query('/' + id, id) as Promise<TaskReadDetail | Failure>,
    relations: (id: number, direction: TaskRelationDirection, cursor?: string, limit?: number) =>
      page('/' + id + '/relations?direction=' + direction, cursor, limit),
    dispose() {
      disposed = true;
      subscription.unsubscribe();
      clear();
    },
  };
}

export function taskReadLifecycle(tasks: SessionStore<TasksSession>) {
  let sequence = 0;
  function subscribeTaskReads(sessionId: string | null) {
    if (!sessionId) return () => {};
    const select = () => tasks.select(tasks.store.state, sessionId);
    const waiting = () => select().readState === 'loading' || select().readState === 'refreshing';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (!waiting()) {
        clearTimeout(timer);
        timer = undefined;
      } else if (timer === undefined) timer = setTimeout(() => tasks.update(sessionId, failTaskRead), READ_TIMEOUT_MS);
    };
    const subscription = tasks.store.subscribe(schedule);
    schedule();
    return () => {
      subscription.unsubscribe();
      clearTimeout(timer);
    };
  }
  function reconnectTaskReads(sessionId: string) {
    tasks.update(sessionId, (current) => startTaskRead(current));
  }
  function requestTaskRefresh(send: SessionFrameSender, sessionId: string) {
    const requestId = 'tasks-' + Date.now() + '-' + ++sequence;
    tasks.update(sessionId, (current) => startTaskRead(current, requestId));
    try {
      send(sessionId, { type: TASKS_CHANNEL_TYPE, payload: { action: 'refresh', requestId } });
    } catch {
      tasks.update(sessionId, failTaskRead);
    }
  }
  return { subscribeTaskReads, reconnectTaskReads, requestTaskRefresh };
}
