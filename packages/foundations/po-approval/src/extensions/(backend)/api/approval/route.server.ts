import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createVerifiedApprovalApi } from '../../../../services/verifiedApproval';
import approvalHostRoot from '../../root.server';

export default defineRoute(
  Effect.map(approvalHostRoot.tag, (root) => ({
    basePath: 'approval',
    start: () => createVerifiedApprovalApi(() => (typeof root === 'function' ? root() : root)),
  })),
);
