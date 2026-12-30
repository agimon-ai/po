import { AUTO_STOP_ACTION, DEFAULT_AUTO_STOP_DELAYS, decideOnRecheck } from '@agimon-ai/po-autostop';
import {
  BACKGROUND_RUNNER_DEADLINE_MS,
  BACKGROUND_WORK_HOLDING_PROVIDERS,
  holdsSettledSession,
  holdsSettledSessionAfterRunnerDeadline,
} from '@agimon-ai/po-core/backgroundWork';
import type { PoHubSessionExecutionState } from '@agimon-ai/po-core/hubChannel';

import type { SessionFinishedDecision } from './type';

export const SESSION_FINISHED_COOLDOWN_MS = DEFAULT_AUTO_STOP_DELAYS.cooldownMs;

/** The completion test shared by spoken notices and native push, after the initial cooldown. */
export function decideSessionFinished(
  state: PoHubSessionExecutionState | undefined,
  holdingSince: number | undefined,
  now: number,
): SessionFinishedDecision {
  // Unknown background work cannot prove the run finished.
  if (!state?.backgroundWork) return { action: 'unavailable' };
  const expired = holdingSince !== undefined && now - holdingSince >= BACKGROUND_RUNNER_DEADLINE_MS;
  const holds = expired ? holdsSettledSessionAfterRunnerDeadline : holdsSettledSession;
  const { items, errors } = state.backgroundWork;
  if (items.some(holds) || errors.some((error) => BACKGROUND_WORK_HOLDING_PROVIDERS.includes(error.provider)))
    return {
      action: 'hold',
      delayMs: SESSION_FINISHED_COOLDOWN_MS,
      holdingSince: holdingSince ?? now,
    };
  const decision = decideOnRecheck(state, DEFAULT_AUTO_STOP_DELAYS);
  if (decision.action === AUTO_STOP_ACTION.recheck) return { action: 'recheck', delayMs: decision.delayMs };
  return { action: decision.action === AUTO_STOP_ACTION.shutdown ? 'finished' : 'stand-down' };
}
