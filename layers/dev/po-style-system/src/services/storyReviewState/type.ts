import type { FileSystem } from '@agimon-ai/po-core/platform';

import type { RenderProvenance } from '../../types/renderProvenance';
import type { StyleSystemPath } from '../stylePath';
export interface StoryReviewStateOptions {
  fs: FileSystem;
  path: StyleSystemPath;
  sessionId: string;
  piAgentDirectory: string;
}
export interface StoredReview {
  reviewId: string;
  artifactId: string;
  provenance: RenderProvenance;
  status: string;
  /** Remember a verified result or unsent work while its checkout/evidence is unavailable. */
  statusBeforeDrift?: string;
  attempts?: readonly { readonly state: string }[];
}
export interface RecoveryChecks<T> {
  current(review: T): Promise<boolean>;
  evidence(review: T): Promise<boolean>;
  canResume(review: T): Promise<boolean>;
}
