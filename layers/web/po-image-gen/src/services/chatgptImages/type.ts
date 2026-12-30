import type { Effect } from 'effect';

export interface ChatgptImageRequest {
  readonly prompt: string;
  readonly transparentBackground?: boolean;
  readonly images?: readonly { readonly data: string; readonly mimeType: string }[];
  readonly correlationId: string;
}

export interface ChatgptImageResult {
  readonly data: string;
  readonly mimeType: 'image/png';
  readonly requestId?: string;
  readonly generationId?: string;
}

export interface ChatgptImageClient {
  readonly available: Effect.Effect<boolean>;
  readonly generate: (request: ChatgptImageRequest) => Effect.Effect<ChatgptImageResult, Error>;
}
