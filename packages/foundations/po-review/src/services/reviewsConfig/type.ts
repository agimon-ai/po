import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { ReviewPolicyStatus, ReviewSeverity } from '@agimon-ai/po-core/review';

export const REVIEW_TOOLS = ['web_search', 'web_open', 'read_doc', 'bash', 'browser'] as const;
export type ReviewTool = (typeof REVIEW_TOOLS)[number];

export interface ReviewEvidencePolicy {
  readonly tools?: readonly ReviewTool[];
  readonly maxToolCalls?: number;
  readonly openLinkedSources?: readonly string[];
}

export interface ConfiguredReviewRule extends ReviewEvidencePolicy {
  readonly match: {
    readonly subject: string;
    readonly facts?: Readonly<Record<string, string | readonly string[]>>;
  };
  readonly severity: ReviewSeverity;
  readonly before?: string;
  readonly after?: string;
  readonly unavailable?: 'block';
  readonly escalateAfter?: number;
  readonly model?: string;
}

export interface ReviewsConfigSnapshot {
  /** Explicit off overrides, so compatibility criteria cannot re-enable them. */
  readonly disabledRuleIds?: readonly string[];
  readonly status: ReviewPolicyStatus;
  readonly policyReadable: boolean;
  readonly policyRevision: string;
  readonly rules: Readonly<Record<string, ConfiguredReviewRule>>;
  readonly hasCodeLintKeys: boolean;
  readonly warning?: string;
  readonly error?: string;
}

export interface ReviewsConfigLoaderOptions {
  readonly fs: FileSystem;
  readonly cwd: string;
  readonly homeDirectory?: string;
}

export interface ReviewsConfigLoader {
  load(signal?: AbortSignal): Promise<ReviewsConfigSnapshot>;
  invalidate(): void;
}
