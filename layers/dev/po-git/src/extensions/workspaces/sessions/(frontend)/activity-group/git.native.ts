import { defineActivityGroup } from '@agimon-ai/po-core/native';
import { BranchIcon } from '@agimon-ai/po-native-components';
import { createElement } from 'react';

import { worktreesTab } from '../_components/WorktreesPanel.native';
import { gitChangesActivitySource } from '../_lib/gitChangesStore.native';
import { worktreeActivitySource } from '../_lib/worktreesActivityStore.native';

export default defineActivityGroup({
  // no-untranslated-jsx: ignore - Git is the product name and stays unchanged in every locale.
  label: 'Git',
  keys: 'g w',
  icon: () => createElement(BranchIcon),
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
