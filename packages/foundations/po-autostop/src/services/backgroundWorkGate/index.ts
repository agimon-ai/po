import {
  BACKGROUND_WORK_HOLDING_PROVIDERS,
  holdsSettledSession,
  holdsSettledSessionAfterRunnerDeadline,
  type PoBackgroundWorkService,
} from '@agimon-ai/po-core/backgroundWork';

/** What is holding a session open, named so a stuck shutdown can say why. */
export interface BackgroundWorkSummary {
  readonly active: boolean;
  /** `provider:id` for each item the session still owns. */
  readonly items: readonly string[];
  /** `provider: message` for each provider whose snapshot failed. */
  readonly errors: readonly string[];
}

export interface BackgroundWorkGate {
  hasActiveWork(sessionId: string): boolean;
  inspect(sessionId: string, runnerDeadlineExpired?: boolean): BackgroundWorkSummary;
}

const NO_WORK: BackgroundWorkSummary = Object.freeze({ active: false, items: [], errors: [] });

/**
 * Tracks the current background-work coordinator. Only runners and subagents
 * count, and it fails closed when their snapshot is uncertain.
 */
export function createBackgroundWorkGate(current: () => PoBackgroundWorkService | undefined): BackgroundWorkGate {
  const inspect = (sessionId: string, runnerDeadlineExpired = false): BackgroundWorkSummary => {
    const backgroundWork = current();
    if (!backgroundWork) return NO_WORK;
    try {
      const snapshot = backgroundWork.snapshot(sessionId);
      const items = snapshot.items
        .filter(runnerDeadlineExpired ? holdsSettledSessionAfterRunnerDeadline : holdsSettledSession)
        .map((item) => `${item.provider}:${item.id}`);
      const errors = snapshot.errors
        .filter((error) => BACKGROUND_WORK_HOLDING_PROVIDERS.includes(error.provider))
        .map((error) => `${error.provider}: ${error.message}`);
      return { active: items.length > 0 || errors.length > 0, items, errors };
    } catch (error) {
      return {
        active: true,
        items: [],
        errors: [`snapshot: ${error instanceof Error ? error.message : String(error)}`],
      };
    }
  };
  return {
    hasActiveWork: (sessionId) => inspect(sessionId).active,
    inspect,
  };
}
