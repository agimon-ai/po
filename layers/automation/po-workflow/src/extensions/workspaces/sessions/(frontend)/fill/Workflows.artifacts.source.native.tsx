import { defineFill } from '@agimon-ai/po-core/native';
import { WorkflowIcon } from '@agimon-ai/po-native-components';

import type { ArtifactSourceContribution } from '../../../../../types/artifactSource';
import { isBlankPlaceholder, WORKFLOW_ARTIFACT_FOLDER } from '../_lib/workflowArtifactSource';
import { WorkflowsBodyNative } from './_components/WorkflowsArtifactSource.native';

/** Fills slot `artifacts.source` on native: workflow runs and the files their jobs write. */
export default defineFill({
  slot: 'artifacts.source',
  id: 'workflows',
  data: {
    version: 1,
    label: 'Workflows',
    icon: WorkflowIcon,
    folders: [WORKFLOW_ARTIFACT_FOLDER],
    omit: isBlankPlaceholder,
    panel: WorkflowsBodyNative,
  } satisfies ArtifactSourceContribution,
});
