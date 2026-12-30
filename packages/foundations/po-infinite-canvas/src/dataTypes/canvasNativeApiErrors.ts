import type { BoundedFileSource } from '@agimon-ai/po-web-components/text';
import { Data } from 'effect';

/** A refused call; `status` is the HTTP status, `409` when the board changed elsewhere. */
export class CanvasNativeApiError extends Data.TaggedError('CanvasNativeApiError')<{
  readonly message: string;
  readonly status: number;
}> {}

export class CanvasMediaTooLarge extends Data.TaggedError('CanvasMediaTooLarge')<{
  readonly file: BoundedFileSource;
}> {
  override get message(): string {
    return 'This media is too large to preview.';
  }
}
