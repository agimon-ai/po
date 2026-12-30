import { defineMethod } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createApprovalGlobalDecideMethod } from '../_lib/approval-methods.server';
import approvalHostRoot from '../root.server';

export default defineMethod(Effect.map(approvalHostRoot.tag, (root) => createApprovalGlobalDecideMethod(root)));
