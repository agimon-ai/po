import { t } from '@agimon-ai/po-core/web';
import { defineFill } from '@agimon-ai/po-core/web';
import { PaletteIcon } from '@agimon-ai/po-web-components';

import type { ArtifactSourceContribution } from '../../../../../types/artifactSource';
import { RendersArtifactSource } from '../_components/RendersArtifactSource';

/** Fills slot `artifacts.source`: the Renders section of the Artifacts face, for the story renders a person saves. */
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
    panel: RendersArtifactSource,
  } satisfies ArtifactSourceContribution,
});
