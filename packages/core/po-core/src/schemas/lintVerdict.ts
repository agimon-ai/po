import { defineServiceContract } from './serverScope';

/**
 * Session service reporting the current architectural code-lint verdict for a local extension build.
 * Provided by `@agimon-ai/po-lint` (or a replacement code-lint provider) when loaded in a session.
 */
export const PO_LINT_VERDICT_SERVICE = 'po/lint-verdict';

export interface LintCurrentVerdict {
  readonly rulesHash: string;
  readonly sourceStamp: string;
  readonly files: number;
  readonly checkedAt: string;
}

export interface PoLintVerdictService {
  readonly sessionId: string;
  /**
   * Returns the clean verdict computed for the current active rule/ignore/coverage fingerprint only,
   * never a historical verdict from an earlier rule set.
   */
  currentVerdict(packageName: string, contentRevision: string, sourceStamp?: string): LintCurrentVerdict | undefined;
}

export const PO_LINT_VERDICT_CONTRACT = defineServiceContract<PoLintVerdictService>()(PO_LINT_VERDICT_SERVICE, {
  scope: 'session',
  description: 'Report the current code-lint build verdict for local extension enablement checks.',
});
