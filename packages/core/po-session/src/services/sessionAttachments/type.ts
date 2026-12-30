import type { PoAttachmentReadResult } from '@agimon-ai/po-contract';
import type { Path } from 'effect';

export interface SessionAttachmentHost {
  readonly path: Pick<Path.Path, 'join' | 'resolve' | 'extname'>;
  readonly homeDirectory: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
}

/** One stored attachment's bytes as the host read them, with the content type its name implies. */
export interface SessionAttachmentContent extends PoAttachmentReadResult {
  mimeType: string;
}

export interface SessionAttachment {
  path: string;
  name: string;
  size: number;
  mimeType: string;
}
