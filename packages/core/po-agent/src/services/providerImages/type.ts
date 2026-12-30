/** Bounds for fitting one inline image. The Node and Worker resizers honor the same fields. */
export interface ImageResizeOptions {
  maxWidth?: number;
  maxHeight?: number;
  maxBytes?: number;
  jpegQuality?: number;
}

/** A fitted image and the dimensions a model needs to map coordinates back to the original. */
export interface ResizedImage {
  data: string;
  mimeType: string;
  originalWidth: number;
  originalHeight: number;
  width: number;
  height: number;
  wasResized: boolean;
}

/** The portable sizing contract: Node binds Pi's resizer, the Worker binds Photon, through matched `.edge` siblings. */
export type ResizeImage = (
  inputBytes: Uint8Array,
  mimeType: string,
  options?: ImageResizeOptions,
) => Promise<ResizedImage | null>;
