export interface RenderImageSource {
  componentName: string;
  appPath: string;
  storyName?: string;
  darkMode?: boolean;
}

export interface RenderImageMetadata extends RenderImageSource {
  evidenceState?: 'durable' | 'ephemeral-only' | 'missing';
  id: string;
  label: string;
  createdAt: string;
  byteLength: number;
  width: number;
  height: number;
}

export interface RenderImagesPage {
  sessionId: string;
  items: RenderImageMetadata[];
  nextCursor: string | null;
}

export interface RenderImage extends RenderImageMetadata {
  sessionId: string;
  data: string;
  mimeType: 'image/png';
  /** Present only for bounded chunk reads. byteLength remains the full image size. */
  offset?: number;
  sourceSha256?: string;
}

export interface PromotedRenderImage {
  sessionId: string;
  path: string;
}

export interface RenderImageChunkRequest {
  offset: number;
  count: number;
  sourceSha256?: string;
}
