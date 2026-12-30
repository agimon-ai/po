import { defineLeaderBinding, t } from '@agimon-ai/po-core/web';

import { openCatalog } from '../_lib/catalogStore';

const WORKFLOWS_GROUP = {
  key: 'w',
  get label() {
    return t('workflow.ui.workflows.lowercase', 'workflows');
  },
  get detail() {
    return t('workflow.ui.multiStepRuns', 'multi-step agent runs');
  },
};

// SPC w l opens the catalog. SPC w r opened the old runs tab, which a run's
// workflow session and its dock face replace; recovery (w c) is TUI-only.
export default defineLeaderBinding({
  id: 'po-workflow.catalog',
  path: [
    WORKFLOWS_GROUP,
    {
      key: 'l',
      get label() {
        return t('workflow.ui.launch.lowercase', 'launch');
      },
      get detail() {
        return t('workflow.ui.pickAndLaunch', 'pick a workflow and launch it');
      },
    },
  ],
  run: (context) => {
    if (context.sessionId !== null) openCatalog(context.sessionId);
  },
});
