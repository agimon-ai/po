import { defineFill, t } from '@agimon-ai/po-core/native';
import { PlayCircleIcon } from '@agimon-ai/po-native-components';

import type { ArtifactSourceContribution } from '../../../../../types/artifactSource';
import { isVideoArtifactNative, VideosArtifactSourceNativeContainer } from './_components/VideosArtifactSource.native';

/** The native Artifacts sheet's Videos section: this session's compositions, MP4 renders, and Repository projects. */
export default defineFill({
  slot: 'artifacts.source',
  id: 'videos',
  data: {
    version: 1,
    get label() {
      return t('videoEditor.ui.videos', 'Videos');
    },
    icon: PlayCircleIcon,
    folders: [],
    match: isVideoArtifactNative,
    panel: VideosArtifactSourceNativeContainer,
  } satisfies ArtifactSourceContribution,
});
