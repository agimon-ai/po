import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { LintExecution } from '../services/lintExecution/type';
import type { ReviewLimiter } from '../services/reviewLimiter/type';
import type { ReviewState } from '../services/reviewState/type';
import type { SessionReviewOptions } from '../services/sessionReview/type';

export const LINT_LIMITER_CONTRACT = defineServiceContract<ReviewLimiter>()('po/lint-limiter', {
  scope: 'host',
  description: 'Register review concurrency limits and acquire cancellable permits shared across the host.',
});

export const LINT_STATE_CONTRACT = defineServiceContract<ReviewState>()('po/lint', {
  scope: 'workspace',
  description: 'Attach session review ledgers to the workspace review state and shared concurrency limiter.',
});

/** The file-edit change feed as po-lint reads it. Owned by po-file-edit; lint loads without it. */
export type LintFileChanges = NonNullable<ReturnType<NonNullable<SessionReviewOptions['fileChanges']>>>;

/** po-file-edit's optional `po/file-edit-changes` session feed, keyed by the same id. */
export const FILE_EDIT_CHANGES_CONTRACT = defineServiceContract<LintFileChanges>()('po/file-edit-changes', {
  scope: 'session',
  description: 'Paths the session changed through file edits, for reviewers that re-check edited files.',
});

export const LINT_EXECUTION_CONTRACT = defineServiceContract<LintExecution>()('po/lint-execution', {
  scope: 'session',
  description: 'Authorize lint snapshots and optionally run bounded isolated project lint checks.',
});
