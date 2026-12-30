import { defineFill } from '@agimon-ai/po-core/web';
import { TaskIcon } from '@agimon-ai/po-web-components';

export default defineFill({
  data: {
    version: 1,
    label: 'Tasks',
    translateLabel: (t: (key: string, fallback: string) => string) => t('task.activityGroup.label', 'Tasks'),
    source: 'task_graph',
    destination: 'tasks',
    icon: TaskIcon,
  },
});
