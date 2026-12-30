import type { PoConfigContext, ReviewConfigService } from '@agimon-ai/po-config';
import type { BackgroundProviderWorkItem } from '@agimon-ai/po-core/backgroundWork';
import type { PoSessionExtension } from '@agimon-ai/po-core/headless';
import type { PoHeadlessExecutionContext, PoHeadlessHook } from '@agimon-ai/po-core/headless';
import type { PoLintVerdictService } from '@agimon-ai/po-core/lintVerdict';
import type { ModelTierService } from '@agimon-ai/po-core/modelTiers';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type {
  PoReviewFreshnessService,
  PoReviewActivityService,
  ReviewerRegistration,
} from '@agimon-ai/po-core/review';
import type { PO_MODULE_LOADER_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';
import type { Digest } from 'effect/crypto';

import type { EvalResult } from '../../types/vibeLint';
import type { CodeReviewRequestResult, CodeReviewView } from '../../types/webCodeReview';
import type { LintExecution } from '../lintExecution/type';
import type { PatternMatch } from '../patternService/type';
import type { ReviewAgentBinding } from '../reviewAgent/type';
import type { ReviewLimiter } from '../reviewLimiter/type';
import type { ReviewFile, ReviewState } from '../reviewState/type';

export interface SessionReviewOptions {
  reviewFreshness?: () => PoReviewFreshnessService | undefined;
  reviewActivity?: () => PoReviewActivityService | undefined;
  lintExecution?: () => LintExecution | undefined;
  path: Path.Path;
  moduleLoader: typeof PO_MODULE_LOADER_CONTRACT.Service;
  digest?: typeof Digest.Digest.Service;
  invocation?: typeof PoInvocation.Service;
  reviewConfig?: Pick<ReviewConfigService, 'resolve' | 'resolveFeature'>;
  modelTiers?: () => ModelTierService | undefined;
  fs: FileSystem;
  /** Optional existing file-edit scan feed, read live so provider replacement cannot retain it. */
  fileChanges?: () =>
    | {
        readonly sessionId: string;
        subscribe(listener: (paths: readonly string[]) => Promise<void>): () => void;
        flush(): Promise<void>;
      }
    | undefined;
  /** Session-language chrome only, never review findings or agent prompts. */
  t?: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;
  execution: PoHeadlessExecutionContext;
  subscribeSelection?: (changed: () => void) => () => void;
  inspectSessionExtension?(layer: string): Promise<PoSessionExtension | undefined>;
  snapshot?: PoConfigContext;
  homeDirectory: string;
  workspace: ReviewState;
  global: ReviewLimiter;
  signal: AbortSignal;
  /** Read per review; absent when no team layer binds `po/delegation`, which limits review to rules and preflight. */
  reviewAgent: () => ReviewAgentBinding | undefined;
  /** Receives the cockpit view after changes, coalesced; absent where nothing listens. */
  publish?: (view: CodeReviewView) => void;
  /** Called when the background review starts or ends, so its background-work registration republishes. */
  holdChanged?: () => void;
}

export interface SessionReviewRuntime {
  readonly hooks: readonly PoHeadlessHook[];
  readonly restore: () => Promise<void>;
  observeChanges(paths: readonly string[]): Promise<void>;
  check(input: { files: string[]; mode?: 'rules' | 'preflight' | 'full' }, signal: AbortSignal): Promise<EvalResult>;
  patterns(input: { files: string[] }, signal: AbortSignal): Promise<Record<string, PatternMatch[]>>;
  reviewPending(signal: AbortSignal): Promise<EvalResult[]>;
  status(): {
    files: ReviewFile[];
    queued: number;
    inFlight: number;
    reviewer: 'available' | 'unavailable' | 'disabled';
  };
  /** Re-reads config and rule plugins from disk now and re-tracks reviewed files against them. */
  reload(signal: AbortSignal): Promise<ReturnType<SessionReviewRuntime['status']>>;
  view(): Promise<CodeReviewView>;
  /** The person's ask from the cockpit; input is validated here because it comes from the browser. */
  request(input: unknown): Promise<CodeReviewRequestResult>;
  /** Republish after a change the review state cannot see, such as the review agent binding. */
  publishView(): void;
  /** Reviewer adapter registered with po-review for this session. */
  readonly reviewer?: ReviewerRegistration;
  /** Current local-build verdict service for extension enablement checks. */
  readonly lintVerdict?: PoLintVerdictService;
  /** The settled-session review still running, published as po-lint background work so the session stays held. */
  listActiveWork(): readonly BackgroundProviderWorkItem[];
  dispose(): void;
  /** Join interrupted reviews before the session scope releases its dependencies. */
  join?(): Promise<void>;
}

/** What a session's routes read: the live review runtime, absent until its services arrive. */
export interface LintSessionRoot {
  runtime(): SessionReviewRuntime | undefined;
}
