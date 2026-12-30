import type { ReviewConfigService } from '@agimon-ai/po-config';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext, PoWebSearchService } from '@agimon-ai/po-core/headless';
import type { FileSystem, Shell } from '@agimon-ai/po-core/platform';
import type { PoReviewService, ReviewRequest, ReviewResult, ReviewSeverity } from '@agimon-ai/po-core/review';
import type { PoHostNetworkService } from '@agimon-ai/po-core/serverPlugin';
import type { Effect } from 'effect';

import type { PoReviewPackageConfig } from '../../schemas/packageConfig';
import type { ReviewEvidencePolicy, ReviewsConfigSnapshot } from '../reviewsConfig/type';

/** The hook-safe slice of the optional po/browse session facade. */
export interface ReviewBrowser {
  bind(run: PoCodemodeRun): {
    snapshot(input: { pageId: string; search?: string; fresh: true }): Promise<string>;
  };
}

/** Trusted host consent, never read from the review payload. */
export interface ReviewProviderAuthorization {
  readonly provider: string;
  /** Exact catalog ID without the provider prefix. */
  readonly model: string;
  readonly billingSource: string;
  readonly resolveBillingSource: (provider: string, model: string) => string | undefined;
}

export interface ReviewService extends PoReviewService {
  review(
    request: ReviewRequest,
    signal: AbortSignal,
    authorization?: ReviewProviderAuthorization,
  ): Promise<ReviewResult>;
}

/** Operational details only. Never include a URL, query, draft, response body or exception text. */
export interface WebReadDiagnostic {
  readonly tool: 'web_search' | 'web_open';
  readonly reason: 'unavailable' | 'provider_error' | 'empty' | 'internal_error';
  readonly recovery?: 'unsupported' | 'refused' | 'timeout' | 'network_error' | 'http_error' | 'unreadable' | 'read';
  readonly status?: number;
}

export interface ReviewServiceOptions {
  readonly freshness?: PoReviewService['freshness'];
  readonly execution: Pick<
    PoHeadlessExecutionContext,
    'sessionId' | 'cwd' | 'model' | 'session' | 'textCompletion' | 'toolCompletion' | 'getModel' | 'getAvailableModels'
  > &
    Partial<Pick<PoHeadlessExecutionContext, 'environment'>>;
  readonly webSearch?: () => PoWebSearchService | undefined;
  readonly hostNetwork?: () => Pick<PoHostNetworkService, 'resolveDns' | 'pinnedFetch'> | undefined;
  readonly onWebReadDiagnostic?: (event: WebReadDiagnostic) => void;
  readonly browser?: () => ReviewBrowser | undefined;
  readonly shell?: () => Shell | undefined;
  readonly runEffect?: <A, E>(effect: Effect.Effect<A, E>, signal?: AbortSignal) => Promise<A>;
  readonly loadConfig: (signal?: AbortSignal) => Promise<ReviewsConfigSnapshot>;
  readonly fs?: FileSystem;
  readonly reviewConfig?: () => Pick<ReviewConfigService, 'resolve'> | undefined;
  readonly resolveConfig?: (signal: AbortSignal) => Promise<PoReviewPackageConfig>;
  readonly reviewModels?: readonly string[];
  /** Host model tiers: fallback models after the configured ones, and the shared failure memory. */
  /** The session's background prompt service. Missing makes every review report unavailable. */
  readonly prompts?: () => import('@agimon-ai/po-core/modelPrompts').ModelPromptService | undefined;
  readonly modelTiers?: () =>
    | Pick<import('@agimon-ai/po-core/modelTiers').ModelTierService, 'resolve' | 'report' | 'health'>
    | undefined;
  readonly fallback: 'any' | 'configured';
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  /** Optional override for workspace `read_doc`. When omitted, uses canonical workspace-contained `fs`. */
  readonly readDoc?: (path: string, signal: AbortSignal) => Promise<string>;
}

export interface ActiveReviewRule extends ReviewEvidencePolicy {
  readonly id: string;
  readonly prose: string;
  readonly severity: ReviewSeverity;
  readonly block: boolean;
  readonly escalateAfter?: number;
  readonly model?: string;
}
