import { defineFill, t } from '@agimon-ai/po-core/native';
import { PaletteIcon } from '@agimon-ai/po-native-components';

import type { ArtifactSourceContribution } from '../../../../../types/artifactSource';
import { RendersArtifactSourceNative } from '../_components/RendersArtifactSource.native';

/** Fills slot `artifacts.source` on native: the Renders section for story renders. */
export default defineFill({
  slot: 'artifacts.source',
  id: 'style-system',
  data: {
    version: 1,
    get label() {
      return t('styleSystem.ui.renders', 'Renders');
    },
    icon: PaletteIcon,
    folders: ['style-system-renders'],
    panel: RendersArtifactSourceNative,
  } satisfies ArtifactSourceContribution,
});
