import type { PoFeatureAuthFailure, PoImageGenerationError } from '@agimon-ai/po-core/headless';

export interface ImagegenDetails {
  savedPath?: string;
  requestId?: string;
  generationId?: string;
  saveWarning?: string;
  failure?: PoImageGenerationError['failure'];
  authFailure?: PoFeatureAuthFailure;
  /** Local reference files in request order, hashed as read; conversation images have no path and are not listed. */
  inputImages?: { path: string; sha256: string }[];
}
