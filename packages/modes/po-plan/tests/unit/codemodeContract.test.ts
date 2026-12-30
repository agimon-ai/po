import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { it } from 'vitest';

import { createPlanAdminNamespace } from '../../src/services/planAdminNamespace';
import { createPlanNamespace } from '../../src/services/planNamespace';

const run = { sessionId: 's', caller: 'main', signal: new AbortController().signal, onDispose() {} } as const;

it('checks the PlanAdmin discovery contract', () => {
  const namespace = createPlanAdminNamespace(run as never);
  assertCodemodeContract({ namespace, run });
});

it('checks the Plan discovery contract', () => {
  const namespace = createPlanNamespace(run as never);
  assertCodemodeContract({ namespace, run });
});
