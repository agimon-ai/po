/** A JSON-safe preview of one admitted file. Media stays a reference; Author never copies its bytes. */
export type AuthorRenderedPreview =
  | {
      kind: 'image' | 'video' | 'pdf';
      src: { scope: 'workspace' | 'artifacts' | 'temporary'; path: string };
      mimeType: string;
      timeSeconds?: number;
    }
  | { kind: 'text'; text: string; language?: string; truncated: boolean }
  | { kind: 'table'; sheet?: string; rows: string[][]; truncated: boolean }
  | { kind: 'slides'; titles: string[]; truncated: boolean }
  | { kind: 'html'; html: string; truncated: boolean }
  | { kind: 'custom'; type: string; data: unknown }
  | { kind: 'unavailable'; reason: string };

export interface AuthorPreviewRequest {
  /** Workspace-relative path, `artifact:<rel>`, `temporary:<rel>`, or an absolute path inside the session artifact folder. */
  path: string;
  /** Lowers the built-in text or HTML excerpt cap; never raises it. */
  maxBytes?: number;
  /** A frame time for video previews, in seconds. */
  timeSeconds?: number;
}

export interface AuthorPreviewProvider {
  /** Lowercase id `[a-z][a-z0-9-]{0,31}`, unique in the session. */
  readonly id: string;
  /** Pure, synchronous, edge-safe. `type` is the canvas type `po/author` assigns the path. */
  match(path: string, type: string): boolean;
  /** Resolve `undefined` to let the next provider, or the built-in renderer, answer. */
  render(request: AuthorPreviewRequest, signal: AbortSignal): Promise<AuthorRenderedPreview | undefined>;
}
