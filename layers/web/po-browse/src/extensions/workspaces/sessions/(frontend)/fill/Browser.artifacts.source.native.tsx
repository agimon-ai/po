import { defineFill, t } from '@agimon-ai/po-core/native';
import { GlobeIcon } from '@agimon-ai/po-native-components';

import type { ArtifactSourceContribution } from '../../../../../types/artifactSource';
import { BrowserArtifactSourceNative } from '../_components/BrowserArtifactSource.native';

/** Fills slot `artifacts.source` on native: the Browser section for screenshots and downloads. */
export default defineFill({
  slot: 'artifacts.source',
  id: 'browse',
  data: {
    version: 1,
    label: t('browse.ui.browser', 'Browser'),
    translateLabel: (translate) => translate('browse.ui.browser', 'Browser'),
    icon: GlobeIcon,
    folders: ['screenshots', 'downloads'],
    panel: BrowserArtifactSourceNative,
  } satisfies ArtifactSourceContribution,
});
