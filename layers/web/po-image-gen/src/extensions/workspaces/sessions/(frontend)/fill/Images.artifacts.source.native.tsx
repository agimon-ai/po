import { defineFill, t } from '@agimon-ai/po-core/native';
import { ImageIcon } from '@agimon-ai/po-native-components';

import type { ArtifactSourceContribution } from '../../../../../types/artifactSource';
import { ImagesArtifactSourceNative } from '../_components/ImagesArtifactSource.native';

/** Fills slot `artifacts.source` on native: the Images section for generated images. */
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
    panel: ImagesArtifactSourceNative,
  } satisfies ArtifactSourceContribution,
});
