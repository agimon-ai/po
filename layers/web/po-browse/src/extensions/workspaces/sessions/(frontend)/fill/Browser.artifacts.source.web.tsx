import { t } from '@agimon-ai/po-core/web';
import { defineFill } from '@agimon-ai/po-core/web';
import { GlobeIcon } from '@agimon-ai/po-web-components';

import type { ArtifactSourceContribution } from '../../../../../types/artifactSource';
import { BrowserArtifactSource } from '../_components/BrowserArtifactSource';

/** Fills slot `artifacts.source`: the Browser section of the Artifacts face, for the folders po-browse writes. */
export default defineFill({
  slot: 'artifacts.source',
  id: 'browse',
  data: {
    version: 1,
    label: t('browse.ui.browser', 'Browser'),
    translateLabel: (translate) => translate('browse.ui.browser', 'Browser'),
    icon: GlobeIcon,
    folders: ['screenshots', 'downloads'],
    panel: BrowserArtifactSource,
  } satisfies ArtifactSourceContribution,
});
