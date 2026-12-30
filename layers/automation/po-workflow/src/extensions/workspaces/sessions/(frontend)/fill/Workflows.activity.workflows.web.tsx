import { defineFill } from '@agimon-ai/po-core/web';

import { WorkflowsActivitySection } from './_components/WorkflowsActivitySection';

// Same name as the group: the dock renders this inside it, in place of the
// widget's bare presence signal.
export default defineFill({
  slot: 'activity.workflows',
  id: 'workflows',
  component: WorkflowsActivitySection,
});
