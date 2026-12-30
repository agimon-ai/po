import { subscribeTaskReads } from '../../channel/_lib/tasksStore.native';
import { createTasksTab } from './createTasksTab';

export const tasksTab = createTasksTab(subscribeTaskReads);
