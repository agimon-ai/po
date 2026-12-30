import { defineLeaderBinding, type LeaderBindingFile } from '@agimon-ai/po-core/web';

import { tasksTab } from '../activity-group/_lib/tasksTab';

export default defineLeaderBinding({
  path: [
    { key: 't', label: 'tasks', translateLabel: (t) => t('task.activityGroup.label', 'Tasks') },
    { key: 'l', label: 'list', translateLabel: (t) => t('task.leader.list', 'list') },
  ],
  run: (context) => context.openTransientTab(tasksTab()),
}) as LeaderBindingFile;
