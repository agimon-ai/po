import type { InteractionCoverage, ReviewSettingsDescriptor } from '../../types/reviewSettings';
export interface ReviewSettingsRegistry {
  readonly registryRevision: number;
  /** Invalidate in-flight consent immediately on host writes, even before config reload. */
  onHostWrite?(invalidate: () => void): () => void;
  notifyHostWrite?(): void;
  register(
    descriptor: ReviewSettingsDescriptor & { interactionCoverage?: () => Promise<InteractionCoverage> },
  ): () => void;
  interactionCoverage?(descriptor: ReviewSettingsDescriptor): Promise<InteractionCoverage>;
  lookup(id: string): ReviewSettingsDescriptor | undefined;
  snapshot(): readonly ReviewSettingsDescriptor[];
}
