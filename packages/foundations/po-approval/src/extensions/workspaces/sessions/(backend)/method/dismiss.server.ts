import { defineMethod } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import approvalSessionRoot from '../root.server';
import { createApprovalDismissMethod } from './_lib/approval-methods.server';

export default defineMethod(Effect.map(approvalSessionRoot.tag, (root) => createApprovalDismissMethod(root)));
