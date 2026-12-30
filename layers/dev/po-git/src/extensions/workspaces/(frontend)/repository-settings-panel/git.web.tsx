import { t } from '@agimon-ai/po-core/web';
import { defineRepositorySettingsPanel } from '@agimon-ai/po-core/web';

import { GitAuthPanel } from './_components/GitAuthPanel';

export default defineRepositorySettingsPanel({
  label: t('git.ui.gitRemote', 'Git remote'),
  detail: t(
    'git.ui.howThisWorkspaceSSessionsReachTheRemoteWhenYouPullPushOrRebaseFromTheCockpit',
    "How this workspace's sessions reach the remote when you pull, push or rebase from the cockpit.",
  ),
  order: 50,
  component: GitAuthPanel,
});
