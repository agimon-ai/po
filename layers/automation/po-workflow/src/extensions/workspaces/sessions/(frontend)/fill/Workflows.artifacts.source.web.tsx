import { defineFill } from '@agimon-ai/po-core/web';
import { WorkflowIcon } from '@agimon-ai/po-web-components';

import type { ArtifactSourceContribution } from '../../../../../types/artifactSource';
import { isBlankPlaceholder, WORKFLOW_ARTIFACT_FOLDER } from '../_lib/workflowArtifactSource';
import { WorkflowsBody } from './_components/WorkflowsArtifactSource';

/** Fills slot `artifacts.source`: the session's workflow runs and the files their jobs write. */
export default defineFill({
  slot: 'artifacts.source',
  id: 'workflows',
  data: {
    version: 1,
    label: 'Workflows',
    icon: WorkflowIcon,
    folders: [WORKFLOW_ARTIFACT_FOLDER],
    omit: isBlankPlaceholder,
    panel: WorkflowsBody,
  } satisfies ArtifactSourceContribution,
});
