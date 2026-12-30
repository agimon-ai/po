import { defineSessionStore, sessionApiPath, type ApiTransport } from '@agimon-ai/po-core/web';

import { TASKS_CHANNEL_TYPE, type WebTasksPayload } from '../../../../../../types/webTasks';
import { parseRead, taskQueries, taskReadLifecycle } from './taskReads';
import {
  failTaskRead,
  parseTasksPayload,
  reduceTaskPreview,
  reduceTasksPayload,
  taskRequests,
  type TasksSession,
} from './tasksModel';

export {
  requestTaskMessage,
  taskEditDraft,
  taskEditInstruction,
  taskMessageInstruction,
  type TaskEditDraft,
  type TasksSession,
} from './tasksModel';

export const tasks = defineSessionStore<TasksSession>({ tasks: [], rev: 0, readState: 'loading' });

export const tasksChannel = tasks.channel<WebTasksPayload>({
  channel: TASKS_CHANNEL_TYPE,
  parse: parseTasksPayload,
  reduce: reduceTasksPayload,
});

export const { requestTaskEdit, requestTaskRemoval, requestTaskRetry, resendTaskRequest } = taskRequests(tasks);

export const { subscribeTaskReads, reconnectTaskReads, requestTaskRefresh } = taskReadLifecycle(tasks);
export function createTaskQueries(sessionId: string, transport?: ApiTransport) {
  return taskQueries(tasks, sessionId, () => sessionApiPath(sessionId) + '/plugins/task', transport);
}

/** Revalidate on visible demand, even when a channel frame is already cached. */
export async function loadTaskPreview(sessionId: string, transport: ApiTransport, signal: AbortSignal, live = false) {
  const select = () => tasks.select(tasks.store.state, sessionId);
  const current = select();
  if (signal.aborted || current.awaitingRefresh) return;
  // The default loading object is shared. Materialize it so a preset reset or session drop invalidates this read.
  if (!Object.hasOwn(tasks.store.state, sessionId)) tasks.update(sessionId, (state) => ({ ...state }));
  const initial = select();
  const stale = () => signal.aborted || select() !== initial;
  try {
    const response = await transport(sessionApiPath(sessionId) + '/plugins/task/tasks?group=active&limit=3', {
      method: 'GET',
      signal: signal as RequestInit['signal'],
    });
    if (response.status === 401 || response.status === 403) {
      if (!signal.aborted) tasks.drop(sessionId);
      return;
    }
    const page = parseRead(await response.json());
    if (signal.aborted || !Object.hasOwn(tasks.store.state, sessionId)) return;
    if (stale() && (!live || !('items' in page) || page.rev <= select().rev)) return;
    if (response.ok && 'items' in page && page.items.length <= 3) {
      const payload = parseTasksPayload({
        generation: page.generation,
        rev: page.rev,
        tasks: page.items,
        summary: page.summary,
        preview: page.items,
        capabilities: { version: 1, list: true, detail: true, relationships: true, refresh: true },
      });
      if (payload) {
        tasks.update(sessionId, (state) => reduceTaskPreview(state, payload));
        return;
      }
    }
  } catch {
    // An unknown workspace or unavailable package must not fall back to a session frame.
  }
  if (!stale()) tasks.update(sessionId, failTaskRead);
}
