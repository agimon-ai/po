import { Effect } from 'effect';

import { createApprovalRoot as createRoot } from '../../src/services/approvalRoot';
import type { ApprovalRootOptions } from '../../src/services/approvalRoot/type';

export function createApprovalRoot(options: Omit<ApprovalRootOptions, 'invocation'>) {
  return createRoot({ ...options, invocation: { runExit: Effect.runPromiseExit } });
}
