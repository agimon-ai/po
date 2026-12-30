import { defineRoot } from '@agimon-ai/po-core/pluginAbi';

import { createApprovalGlobalRoot } from './_lib/globalRoot';

export default defineRoot(createApprovalGlobalRoot, {
  id: '@agimon-ai/po-approval/host',
  // Startup reconciles running calls as interrupted. Quiesce the previous queue before recovery.
  exclusive: true,
});
