import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { PoReviewFreshnessService } from '@agimon-ai/po-core/review';
import type { Path } from 'effect';

export interface CompletionRequest {
  systemPrompt: string;
  input: string;
  signal?: AbortSignal;
}

/** Runs one review through the session's review agent and returns its final reply. */
export type ReviewCompletion = (request: CompletionRequest) => Promise<string>;

export interface EvaluationOptions {
  /** Strict reviewers share a single prompt snapshot. */
  plan?: readonly { modelReference: string; completion: ReviewCompletion }[];
  path?: Path.Path;
  invocation?: typeof PoInvocation.Service;
  freshness?: PoReviewFreshnessService;
  relative?: (file: string) => string;
  configFingerprint?: string;
  policyIdentity?: string;
  timeoutMs?: number;
  completion?: ReviewCompletion;
  signal?: AbortSignal;
  /** Cache identity of the reviewer: the agent and any model override. */
  modelReference?: string;
}

export interface EvalEngineOptions {
  fs: FileSystem;
}
