import type { IntelligenceAuthorityContext, IntelligenceContributionKind } from '@agimon-ai/po-core/intelligence';

import type { ObjectiveStatus, ObjectiveWindowRef, TaskObjectiveLink } from '../objectiveProjection/type';
import type { ObjectiveProfileTenancyVerifier, ObjectiveService, ObjectiveSessionParts } from '../objectives/type';

export const OBJECTIVE_INTELLIGENCE_SOURCE = '@agimon-ai/po-intelligence';
export const OBJECTIVE_INTELLIGENCE_CONTRIBUTOR_ID = 'po-intelligence-objectives';
export const OBJECTIVE_INTELLIGENCE_VERSION = '1.0.0';
export const MAX_OBJECTIVE_INTELLIGENCE_ITEMS = 64;
export const MAX_OBJECTIVE_INTELLIGENCE_PAYLOAD_BYTES = 8 * 1024;
export const MAX_OBJECTIVE_INTELLIGENCE_SIGNALS = 8;
export const MAX_OBJECTIVE_INTELLIGENCE_RENDERED_CHARS = 1_200;
export const OBJECTIVE_INTELLIGENCE_FAMILIES = [
  'direction',
  'signal',
  'opportunity',
  'suppression',
] as const satisfies readonly IntelligenceContributionKind[];

export interface ObjectiveIntelligenceOptions {
  /** Returns verified applied profile tenancy facts (never inferred from profile name prefix). */
  readVerifiedTenancy?: ObjectiveProfileTenancyVerifier;
  /** Returns current objective status, or undefined when unavailable / not designated. */
  readStatus?: (
    authority: IntelligenceAuthorityContext,
    signal: AbortSignal,
  ) => Promise<ObjectiveStatus | undefined> | ObjectiveStatus | undefined;
  /** Optional explicit task-to-objective links keyed strictly by objectiveId. */
  readTaskLinks?: (
    authority: IntelligenceAuthorityContext,
    signal: AbortSignal,
  ) => Promise<readonly TaskObjectiveLink[]> | readonly TaskObjectiveLink[];
  /** Optional waitingObjectiveWindow refs from blocked tasks / non-due windows. */
  readWaitingObjectiveWindows?: (
    authority: IntelligenceAuthorityContext,
    signal: AbortSignal,
  ) => Promise<readonly ObjectiveWindowRef[]> | readonly ObjectiveWindowRef[];
  /** Optional already-handled/delivered objective keys (definitionToken, windowId, or id:windowId). */
  readHandledObjectiveKeys?: (
    authority: IntelligenceAuthorityContext,
    signal: AbortSignal,
  ) => Promise<readonly string[]> | readonly string[];
  /** Optional closing-soon threshold in milliseconds. */
  closingSoonMs?: number;
}

export interface SessionObjectiveIntelligenceDeps {
  readonly parts: Pick<ObjectiveSessionParts, 'agent' | 'host' | 'scope'>;
  readonly getActiveObjectives: () => ObjectiveService | undefined;
  /** Optional verified applied profile tenancy provider (falls back to po/profile-runtime verifyAppliedTenancy). */
  readonly verifyTenancy?: ObjectiveProfileTenancyVerifier;
  readonly readTaskLinks?: ObjectiveIntelligenceOptions['readTaskLinks'];
  readonly readWaitingObjectiveWindows?: ObjectiveIntelligenceOptions['readWaitingObjectiveWindows'];
  readonly readHandledObjectiveKeys?: ObjectiveIntelligenceOptions['readHandledObjectiveKeys'];
}
