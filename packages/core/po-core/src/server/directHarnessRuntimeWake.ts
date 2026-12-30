import type { Harness, HarnessOptions } from '@agimon-ai/po-agent';

import type { PoAgentWakeService } from '../schemas/platform';

/** The Harness wake options a host's `agentWake` binds; none where the default timers serve. */
export function agentWakeOptions(
  agentWake: PoAgentWakeService | undefined,
  harness: () => Harness | undefined,
): Pick<HarnessOptions, 'onWake' | 'setTimer'> {
  if (agentWake === undefined) return {};
  return {
    onWake: (wake) => agentWake.onWake(wake, () => harness()?.resume()),
    ...(agentWake.setTimer === undefined ? {} : { setTimer: agentWake.setTimer }),
  };
}
