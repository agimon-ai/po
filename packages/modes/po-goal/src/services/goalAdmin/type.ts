import type { SavedGoal, SavedGoalsStore } from '../savedGoals';

/** One session's Help-only saved goal administration. */
export interface GoalAdminNamespaceOptions {
  readonly sessionId: string;
  readonly store: SavedGoalsStore;
  readonly onChange: (goals: SavedGoal[]) => void;
  assertAvailable(): void;
}
