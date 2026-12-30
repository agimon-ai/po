import { defineSettingsPanel } from '@agimon-ai/po-core/web';
import { FolderIcon } from '@agimon-ai/po-web-components';

import { ScaffoldLibraryPanel } from './_components/ScaffoldLibraryPanel';

/** Settings > Templates: the template sets for new files and projects, and the ones saved on this computer. */
export default defineSettingsPanel({
  label: 'Templates',
  detail: 'Templates for new files and projects, and which ones agents may use.',
  order: 140,
  icon: FolderIcon,
  component: ({ request, requestWithStepUp }) => (
    <ScaffoldLibraryPanel request={request} requestWithStepUp={requestWithStepUp} />
  ),
});
