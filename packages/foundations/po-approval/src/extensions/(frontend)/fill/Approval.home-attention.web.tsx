import { defineFill, type HomeAttentionCountSource } from '@agimon-ai/po-core/web';

import { actionableCount, homeApprovals } from '../../workspaces/sessions/(frontend)/_lib/approvalActivityModel';
import {
  approvalActivity,
  approvalActivitySource,
} from '../../workspaces/sessions/(frontend)/_lib/approvalActivityStore';
import { HomeApprovalsFill } from '../../workspaces/sessions/(frontend)/fill/_components/HomeApprovalsFill';

export default defineFill({
  component: HomeApprovalsFill,
  data: {
    subscribe: approvalActivitySource.subscribe,
    getSnapshot: () => actionableCount(homeApprovals(approvalActivity.store.state).map((entry) => entry.card)),
  } satisfies HomeAttentionCountSource,
});
