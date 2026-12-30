import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { Path } from 'effect';
import type { Digest } from 'effect/crypto';

import type { DeepReadonly, IPoConfigService, PlanningThinkingLevel, PoReviewConfig } from '../../types/config';
import type { StoryReviewConsent } from '../storyCandidates/type';

export interface ReviewModelCandidate {
  readonly model: string;
  readonly thinking?: PlanningThinkingLevel;
  readonly tool?: string;
  readonly allowHyphenThinking?: boolean;
  readonly timeoutMs?: number;
}
export interface ResolvedReviewConfig {
  readonly candidates: readonly ReviewModelCandidate[];
  readonly timeoutMs?: number;
  readonly fallback?: 'configured' | 'any';
  readonly identity: string;
}
type FeatureOrigin = 'default' | 'host' | 'workspace';
export interface ReviewConfigService {
  readStoryConsent?(): Promise<StoryReviewConsent | undefined>;
  resolveFeature(
    id: string,
    defaults: { defaultEnabled: boolean; defaultTrigger?: 'artifact' | 'on-demand' },
  ): {
    enabled: boolean;
    models: readonly string[];
    enabledOrigin: FeatureOrigin;
    fallbackModels?: readonly string[];
    trigger?: 'artifact' | 'on-demand';
    fallbackModelsOrigin?: FeatureOrigin;
    triggerOrigin?: FeatureOrigin;
    modelsOrigin: FeatureOrigin;
  };
  resolve(input: { directory: string; signal?: AbortSignal }): Promise<ResolvedReviewConfig>;
  dispose(): void;
}
export interface ReviewConfigOptions {
  readonly parseReview?: (file: string, text: string) => Promise<ReviewModelCandidate[] | undefined>;
  readStoryConsent?: ReviewConfigService['readStoryConsent'];
  /** Supply only admitted layers. Never infer authority from merged repository settings. */
  getTrustedFeatureSources?(): {
    host?: DeepReadonly<PoReviewConfig['features']>;
    workspace?: DeepReadonly<PoReviewConfig['features']>;
  };
  fs: FileSystem;
  path: Path.Path;
  digest?: typeof Digest.Digest.Service;
  invocation?: typeof PoInvocation.Service;
  homeDirectory?: string;
  workspaceRoot?: string;
  environment: Readonly<Record<string, string | undefined>>;
  getConfigService(): IPoConfigService | undefined;
}
