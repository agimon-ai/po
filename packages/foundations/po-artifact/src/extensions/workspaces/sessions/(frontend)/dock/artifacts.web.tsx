import { defineDockFace } from '@agimon-ai/po-core/web';
import { FileIcon } from '@agimon-ai/po-web-components';

import { ArtifactsFace } from '../_components/ArtifactsFace';
import { artifacts, artifactSeen, unviewedArtifactCount } from '../_lib/artifactsStore';

export default defineDockFace({
  id: 'artifacts',
  label: 'Artifacts',
  translateLabel: (t) => t('artifact.ui.artifacts', 'Artifacts'),
  icon: FileIcon,
  order: 10,
  panel: ArtifactsFace,
  badge: {
    subscribe(listener: () => void) {
      const files = artifacts.store.subscribe(listener);
      const seen = artifactSeen.store.subscribe(listener);
      return () => {
        files.unsubscribe();
        seen.unsubscribe();
      };
    },
    count: unviewedArtifactCount,
  },
});
