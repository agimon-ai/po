import { useT, defineRepositorySettingsPanel } from '@agimon-ai/po-core/web';
import { EmptyState, FolderIcon } from '@agimon-ai/po-web-components';

import { ScaffoldLibraryPanel } from '../../../(frontend)/setting/_components/ScaffoldLibraryPanel';

/** The same page as Settings > Templates, choosing for this repository and keeping its own sets in .po/scaffolds. */
export default defineRepositorySettingsPanel({
  label: 'Templates',
  detail:
    "The template sets agents in this repository see. A choice here overrides this computer's, for this repository's agents only.",
  order: 120,
  icon: FolderIcon,
  component: function RepositoryPanel({ repository, request, requestWithStepUp }) {
    const t = useT();
    return repository ? (
      <ScaffoldLibraryPanel
        key={repository.id}
        request={request}
        requestWithStepUp={requestWithStepUp}
        repositoryId={repository.id}
      />
    ) : (
      <EmptyState
        size="compact"
        icon={<FolderIcon />}
        title={t('scaffold.ui.noRepositoryPicked', 'No repository picked')}
        description={t(
          'scaffold.ui.pickARepositoryAboveToSeeItsScaffolds',
          'Pick a repository above to see its templates.',
        )}
      />
    );
  },
});
