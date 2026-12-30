export interface ImageArtifactMetadata {
  id: string;
  createdAt: string;
  byteLength: number;
}

export interface ImageArtifactList {
  sessionId: string;
  items: ImageArtifactMetadata[];
  nextCursor: string | null;
}

export interface ImageArtifact extends ImageArtifactMetadata {
  sessionId: string;
  originalPath: string;
  sourceSha256: string;
  data: string;
  mimeType: 'image/png';
  /** Present only for a bounded chunk read. byteLength remains the full image size. */
  offset?: number;
}

export interface ImageArtifactChunkRequest {
  offset: number;
  count: number;
  sourceSha256?: string;
}
