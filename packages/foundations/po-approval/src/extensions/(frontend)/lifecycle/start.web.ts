import { defineWebLifecycle } from '@agimon-ai/po-core/web';

import { startApprovalRuntime } from '../../workspaces/sessions/(frontend)/_lib/approvalActivityStore';

export default defineWebLifecycle(startApprovalRuntime);
