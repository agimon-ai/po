import { defineServerTool } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { ApprovalWithdrawParametersSchema } from '../../../../../schemas/apiContracts';
import { APPROVAL_WITHDRAW_TOOL, withdrawApproval } from '../../../../../services/approvalNamespace';
import approvalSessionRoot from '../root.server';

// Hosts with code mode use `approval.withdraw` instead; the session root withdraws this tool while code mode is bound.
export default defineServerTool(
  Effect.map(approvalSessionRoot.tag, (root) => ({
    name: APPROVAL_WITHDRAW_TOOL,
    label: 'Withdraw approval request',
    description:
      'Take back a tool call you sent for the person’s approval and no longer need. Only pending requests can be withdrawn.',
    parameters: ApprovalWithdrawParametersSchema,
    mainAgentOnly: true,
    execute: (_toolCallId, { id }) => withdrawApproval(root.current(), id),
  })),
);
