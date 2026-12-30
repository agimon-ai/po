import { defineFill } from '@agimon-ai/po-core/native';
import { TaskIcon } from '@agimon-ai/po-native-components';

import type { ArtifactSourceContribution } from '../../../../../types/artifactSource';
import { PlansArtifactSourceNative } from './_components/PlansArtifactSource.native';

/** Fills slot `artifacts.source` on native: the Plans section for saved plans. */
export default defineFill({
  slot: 'artifacts.source',
  id: 'plan',
  data: {
    version: 1,
    label: 'Plans',
    icon: TaskIcon,
    folders: ['plans'],
    panel: PlansArtifactSourceNative,
  } satisfies ArtifactSourceContribution,
});
