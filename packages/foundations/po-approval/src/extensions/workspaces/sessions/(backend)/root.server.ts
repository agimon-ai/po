import { PO_APPROVAL_CONTRACT } from '@agimon-ai/po-core/approval';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';

import { createApprovalSession } from './_lib/approvalSession';

export default defineRoot(createApprovalSession, {
  id: '@agimon-ai/po-approval/session',
  exclusive: true,
  inject: [PoHeadlessHost],
  publishes: [PO_APPROVAL_CONTRACT],
});
