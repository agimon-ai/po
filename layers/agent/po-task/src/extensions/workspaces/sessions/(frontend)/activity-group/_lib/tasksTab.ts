import { subscribeTaskReads } from '../../channel/_lib/tasksStore';
import { createTasksTab } from './createTasksTab';

export const tasksTab = createTasksTab(subscribeTaskReads);
