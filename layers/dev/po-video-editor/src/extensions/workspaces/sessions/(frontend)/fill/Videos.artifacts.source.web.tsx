import { defineFill, t } from '@agimon-ai/po-core/web';
import { PlayCircleIcon } from '@agimon-ai/po-web-components';

import type { ArtifactSourceContribution } from '../../../../../types/artifactSource';
import { isVideoArtifact, VideosArtifactSourceContainer } from './_components/VideosArtifactSource';

/** The Artifacts face's Videos section: this session's compositions and their rendered MP4s. */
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
    match: isVideoArtifact,
    panel: VideosArtifactSourceContainer,
  } satisfies ArtifactSourceContribution,
});
