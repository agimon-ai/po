import { defineDockFace } from '@agimon-ai/po-core/native';

import { ArtifactsPanel } from '../_components/ArtifactsPanel.native';
import { artifacts, artifactSeen, unviewedArtifactCount } from '../_lib/artifactsStore.native';

export default defineDockFace({
  id: 'artifacts',
  label: 'Artifacts',
  translateLabel: (t) => t('artifact.ui.artifacts', 'Artifacts'),
  order: 10,
  panel: ArtifactsPanel,
  ownsScroll: true,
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
