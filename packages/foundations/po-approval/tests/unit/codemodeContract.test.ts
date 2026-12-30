import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { it } from 'vitest';

import { createApprovalNamespace } from '../../src/services/approvalNamespace';

const run = { sessionId: 's', caller: 'main', signal: new AbortController().signal, onDispose() {} } as const;

it('checks the Approval discovery contract', () => {
  const namespace = createApprovalNamespace(run as never);
  assertCodemodeContract({ namespace, run });
});
