import { sharedExecutionBudget } from '@agimon-ai/po-host-node/executionBudget';

import { buildRunnerDependencies } from '.';

export function createRunnerDependencies(overrides: Parameters<typeof buildRunnerDependencies>[0]) {
  return buildRunnerDependencies(overrides, sharedExecutionBudget);
}
