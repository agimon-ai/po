import { useT, defineRepositorySettingsPanel } from '@agimon-ai/po-core/web';
import { EmptyState, FolderIcon, PuzzleIcon } from '@agimon-ai/po-web-components';

import { PluginSettingsPage } from '../../../(frontend)/setting/_components/PluginSettingsPage';

/** The same page as Settings > Codex and Claude plugins, editing this workspace's own domains. */
export default defineRepositorySettingsPanel({
  label: 'Codex and Claude plugins',
  detail:
    "This workspace's own domains, kept in its .po/domains.yaml. A domain edited here replaces the computer's domain of the same name in this workspace only.",
  icon: PuzzleIcon,
  order: 110,
  menuGroup: 'extensions',
  component: function RepositoryPanel({ repository, request, requestWithStepUp }) {
    const t = useT();
    return repository ? (
      <PluginSettingsPage
        key={repository.id}
        request={request}
        requestWithStepUp={requestWithStepUp}
        workspaceId={repository.id}
      />
    ) : (
      <EmptyState
        size="compact"
        icon={<FolderIcon />}
        title={t('domain.ui.noRepositoryPicked', 'No repository picked')}
        description={t(
          'domain.ui.pickARepositoryAboveToSeeItsCodex',
          'Pick a repository above to see its Codex and Claude plugins.',
        )}
      />
    );
  },
});
