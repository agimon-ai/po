import { buildRunnerDependencies } from '.';

export function createRunnerDependencies(overrides: Parameters<typeof buildRunnerDependencies>[0]) {
  return buildRunnerDependencies(overrides, () => {
    throw new Error('Edge runner requires an injected execution budget.');
  });
}
