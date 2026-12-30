import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { it } from 'vitest';

import { createBrainNamespace } from '../../src/services/brain';
import { createSelfImproveNamespace } from '../../src/services/selfImproveNamespace';
import { sessionAdminNamespace } from '../../src/services/sessionAdminNamespace';

const run = { sessionId: 's', caller: 'main', signal: new AbortController().signal, onDispose() {} } as const;

it('checks the Brain discovery contract', () => {
  const namespace = createBrainNamespace(run as never);
  assertCodemodeContract({
    namespace,
    run,
    exceptions: [
      {
        member: 'operations',
        fieldPath: '$.operations[].schema',
        reason: 'Each extension supplies its own operation schema.',
      },
    ],
  });
});

it('checks the SelfImprove discovery contract', () => {
  const namespace = createSelfImproveNamespace(run as never);
  assertCodemodeContract({ namespace, run });
});

it('checks the SessionAdmin discovery contract', () => {
  const namespace = sessionAdminNamespace({} as never, () => {}, run.sessionId);
  assertCodemodeContract({ namespace, run });
});
