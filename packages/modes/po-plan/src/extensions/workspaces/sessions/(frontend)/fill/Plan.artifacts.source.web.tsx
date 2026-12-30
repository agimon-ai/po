import { defineFill } from '@agimon-ai/po-core/web';
import { ListIcon } from '@agimon-ai/po-web-components';

import type { ArtifactSourceContribution } from '../../../../../types/artifactSource';
import { PlansArtifactSource } from './_components/PlansArtifactSource';

/** Fills slot `artifacts.source`: the Plans section of the Artifacts face, for the plans write_plan saves. */
export default defineFill({
  slot: 'artifacts.source',
  id: 'plan',
  data: {
    version: 1,
    label: 'Plans',
    icon: ListIcon,
    folders: ['plans'],
    panel: PlansArtifactSource,
  } satisfies ArtifactSourceContribution,
});
