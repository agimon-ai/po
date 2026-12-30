import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { it } from 'vitest';

import { createEnvironmentAdminNamespace } from '../../src/services/environmentAdmin';
import { createEnvironmentNamespace } from '../../src/services/environmentNamespace';

const run = {
  assertHelp() {},
  store: () => ({}),
  assertAvailable() {},
  sessionId: 's',
  caller: 'main',
  signal: new AbortController().signal,
  onDispose() {},
} as const;

it('checks the EnvironmentAdmin discovery contract', () => {
  const namespace = createEnvironmentAdminNamespace(run as never);
  assertCodemodeContract({ namespace, run });
});

it('checks the Environment discovery contract', () => {
  const namespace = createEnvironmentNamespace(run as never);
  assertCodemodeContract({ namespace, run });
});
