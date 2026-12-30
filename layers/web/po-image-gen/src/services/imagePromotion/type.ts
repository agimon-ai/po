import type { FileSystem } from '@agimon-ai/po-core/platform';

export interface ImageArtifactStorage {
  rootForSession(
    sessionId: string,
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<string | undefined>;
}

export interface ImagePromotionBinding {
  fs: FileSystem;
  storage: ImageArtifactStorage;
  signal: AbortSignal;
}
