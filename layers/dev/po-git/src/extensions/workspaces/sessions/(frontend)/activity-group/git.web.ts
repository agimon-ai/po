import { defineActivityGroup } from '@agimon-ai/po-core/web';
import { BranchIcon } from '@agimon-ai/po-web-components';

import { worktreesTab } from '../_components/WorktreesPanel';
import { gitChangesActivitySource } from '../_lib/gitChangesStore';
import { worktreeActivitySource } from '../_lib/worktreesActivityStore';

export default defineActivityGroup({
  // no-untranslated-jsx: ignore - Git is the product name and stays unchanged in every locale.
  label: 'Git',
  keys: 'g w',
  icon: BranchIcon,
  activeSource: {
    subscribe(listener) {
      const stopWorktrees = worktreeActivitySource.subscribe(listener);
      const stopChanges = gitChangesActivitySource.subscribe(listener);
      return () => {
        stopWorktrees();
        stopChanges();
      };
    },
    isActive(sessionId) {
      return worktreeActivitySource.isActive(sessionId) || gitChangesActivitySource.isActive(sessionId);
    },
  },
  marksBackgroundWork: false,
  transientTab: worktreesTab,
});
