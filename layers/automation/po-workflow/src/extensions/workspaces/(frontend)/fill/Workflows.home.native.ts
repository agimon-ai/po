import { t, defineFill } from '@agimon-ai/po-core/native';
import { WorkflowIcon } from '@agimon-ai/po-native-components';

export default defineFill({
  data: {
    version: 1,
    get label() {
      return t('workflow.ui.workflows', 'Workflows');
    },
    source: 'workflow_runs',
    destination: 'workflows',
    icon: WorkflowIcon,
  },
});
