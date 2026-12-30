import { defineFill } from '@agimon-ai/po-core/native';

import type { ArtifactSourceContribution } from '../../../../../types/artifactSource';
import { CompactionArtifactSourceNative } from '../_components/CompactionArtifactSource.native';

/** Host-neutral placeholder icon so po-autocompact needs no extra native UI dependency. */
function CompactionNativeIcon() {
  return null;
}

/** Fills slot `artifacts.source` on native: the Compaction section for summaries and checkpoints. */
export default defineFill({
  slot: 'artifacts.source',
  id: 'autocompact',
  data: {
    version: 1,
    label: 'Compaction',
    translateLabel: (t) => t('autocompact.ui.compaction', 'Compaction'),
    icon: CompactionNativeIcon,
    folders: ['compaction'],
    panel: CompactionArtifactSourceNative,
  } satisfies ArtifactSourceContribution,
});
