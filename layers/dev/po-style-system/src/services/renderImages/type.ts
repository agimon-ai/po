import type { FileSystem } from '@agimon-ai/po-core/platform';

import type { StoryReview } from '../storyReview/type';
import type { StyleSystemPath } from '../stylePath';
export type SavedRender = Pick<StoryReview, 'artifactId' | 'capturedAt' | 'provenance'>;
export interface RenderLedger {
  sessionId: string;
  root: string;
  state: { list(): Promise<readonly SavedRender[]> };
}
export interface RenderImagesOptions {
  fs: FileSystem;
  path: StyleSystemPath;
  sessionId: string;
  checkoutRoot?: string;
  reviewSession?: () => RenderLedger | undefined;
  temporaryDirectory?: string;
  artifactRoot?: () => Promise<string | undefined>;
}

/** Optional cross-plugin artifact service, owned by po-artifact. */
export interface RenderArtifactStorage {
  rootForSession(
    sessionId: string,
    environment: Readonly<Record<string, string | undefined>>,
  ): Promise<string | undefined>;
}
