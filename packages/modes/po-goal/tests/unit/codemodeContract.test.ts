import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { it } from 'vitest';

import { createGoalAdminNamespace } from '../../src/services/goalAdmin';

const run = {
  store: {},
  assertAvailable() {},
  sessionId: 's',
  caller: 'main',
  signal: new AbortController().signal,
  onDispose() {},
} as const;

it('checks the GoalAdmin discovery contract', () => {
  const namespace = createGoalAdminNamespace(run as never);
  assertCodemodeContract({ namespace, run });
});
