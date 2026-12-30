import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import approvalSessionRoot from '../root.server';
import { createApprovalActivityChannel } from './_lib/approval-activity.server';

export default defineChannel(Effect.map(approvalSessionRoot.tag, (root) => createApprovalActivityChannel(root)));
