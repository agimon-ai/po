import { defineWebLifecycle } from '@agimon-ai/po-core/native';

import { startGitChangesRuntime } from '../_lib/gitChangesStore.native';
import { startWorktreeRuntime } from '../_lib/worktreesActivityStore.native';
export default defineWebLifecycle((runtime) => {
  const stopWorktrees = startWorktreeRuntime(runtime);
  const stopChanges = startGitChangesRuntime(runtime);
  return () => {
    stopChanges();
    stopWorktrees();
  };
});
