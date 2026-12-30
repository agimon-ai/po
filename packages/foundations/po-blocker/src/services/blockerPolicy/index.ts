import type { PoBlockerReport } from '@agimon-ai/po-core/hubChannel';

// First retry and escalation, in minutes. New settings require a new policy version.
const delays = {
  technical: [15, 60],
  access: [60, 240],
  internalDependency: [60, 240],
  information: [120, 480],
  externalDependency: [240, 1440],
  decision: [1440, 1440],
} as const;

export function blockerPolicy(category: PoBlockerReport['category']) {
  const [retry, escalate] = delays[category];
  return {
    id: category + ':1',
    version: 1,
    firstRetryMs: retry * 60000,
    escalationMs: escalate * 60000,
    attemptCap: 5,
    backoffFactor: 2,
    maxRetryMs: 86400000,
    jitterPercent: 10,
  };
}
