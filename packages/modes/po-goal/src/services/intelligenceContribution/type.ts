import type { GoalInspectionSnapshot } from '../goalInspection';

export interface GoalIntelligenceContributorDeps {
  readonly inspect: () => GoalInspectionSnapshot;
  readonly isActive: () => boolean;
}
