import { defineFill } from '@agimon-ai/po-core/web';
import { ShrinkIcon } from '@agimon-ai/po-web-components';

import type { ArtifactSourceContribution } from '../../../../../types/artifactSource';
import { CompactionArtifactSource } from '../_components/CompactionArtifactSource';

/** Fills slot `artifacts.source`: the Compaction section of the Artifacts face, for the summaries and checkpoints compaction writes. */
export default defineFill({
  slot: 'artifacts.source',
  id: 'autocompact',
  data: {
    version: 1,
    label: 'Compaction',
    translateLabel: (t) => t('autocompact.ui.compaction', 'Compaction'),
    icon: ShrinkIcon,
    folders: ['compaction'],
    panel: CompactionArtifactSource,
  } satisfies ArtifactSourceContribution,
});
