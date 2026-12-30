import { defineContextAction, t } from '@agimon-ai/po-core/web';

import { openWorkflowCatalogForContext } from '../_lib/catalogStore';

export default defineContextAction({
  id: 'launch-workflow',
  get label() {
    return t('workflow.ui.launchWorkflow', 'Launch workflow');
  },
  get detail() {
    return t('workflow.ui.launchDetail', 'Choose a workflow, review its inputs, then launch it.');
  },
  kinds: ['work-item'],
  order: 20,
  run: (context) => openWorkflowCatalogForContext(context),
});
