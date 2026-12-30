import { defineSessionStore, sessionApiPath, nativeApiTransport } from '@agimon-ai/po-core/native';

import { TASKS_CHANNEL_TYPE, type WebTasksPayload } from '../../../../../../types/webTasks';
import { taskQueries, taskReadLifecycle } from './taskReads';
import { parseTasksPayload, reduceTasksPayload, taskRequests, type TasksSession } from './tasksModel';

/**
 * The native copy of the task graph store. It mirrors tasksStore.ts with the
 * native SDK, since the app provides `@agimon-ai/po-core/native` and never the
 * web contract; the parsing and the edit prompts come from the same model.
 */
export const tasks = defineSessionStore<TasksSession>({ tasks: [], rev: 0, readState: 'loading' });

export const tasksChannel = tasks.channel<WebTasksPayload>({
  channel: TASKS_CHANNEL_TYPE,
  parse: parseTasksPayload,
  reduce: reduceTasksPayload,
});

export const { requestTaskEdit, requestTaskRemoval, requestTaskRetry, resendTaskRequest } = taskRequests(tasks);

export const { subscribeTaskReads, reconnectTaskReads, requestTaskRefresh } = taskReadLifecycle(tasks);
export function createTaskQueries(sessionId: string) {
  return taskQueries(tasks, sessionId, () => sessionApiPath(sessionId) + '/plugins/task', nativeApiTransport);
}
