import { defineFill, t } from '@agimon-ai/po-core/web';
import { ImageIcon } from '@agimon-ai/po-web-components';

import type { ArtifactSourceContribution } from '../../../../../types/artifactSource';
import { ImagesArtifactSource } from '../_components/ImagesArtifactSource';

/** Fills slot `artifacts.source`: the Images section of the Artifacts face, for the images po-image-gen saves. */
export default defineFill({
  slot: 'artifacts.source',
  id: 'image-gen',
  data: {
    version: 1,
    get label() {
      return t('imageGen.images', 'Images');
    },
    icon: ImageIcon,
    folders: ['generated-images'],
    panel: ImagesArtifactSource,
  } satisfies ArtifactSourceContribution,
});
