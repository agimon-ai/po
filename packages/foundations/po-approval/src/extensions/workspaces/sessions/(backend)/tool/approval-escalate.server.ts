import { defineServerTool } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { ApprovalEscalateParametersSchema } from '../../../../../schemas/apiContracts';
import { APPROVAL_ESCALATE_TOOL, escalateApproval } from '../../../../../services/approvalNamespace';
import approvalSessionRoot from '../root.server';

// Hosts with code mode use `approval.escalate` instead; the session root withdraws this tool while code mode is bound.
export default defineServerTool(
  Effect.map(approvalSessionRoot.tag, (root) => ({
    name: APPROVAL_ESCALATE_TOOL,
    label: 'Escalate risky decision to owner',
    description:
      'Request an optional decision-only owner approval card for a risky decision outside required integration gates. Available only to the main foreground agent occupying the chart delegation authority seat.',
    parameters: ApprovalEscalateParametersSchema,
    mainAgentOnly: true,
    execute: (toolCallId, params, _signal, _onUpdate, execution) =>
      escalateApproval(root.current(), params, {
        ...(execution?.caller === undefined ? {} : { caller: execution.caller }),
        toolCallId,
      }),
  })),
);
