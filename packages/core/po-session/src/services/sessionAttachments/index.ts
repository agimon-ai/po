import type { PoAttachmentFiles } from '@agimon-ai/po-contract';
import {
  safeName,
  SESSION_FILE_CONTENT_TYPES,
  SESSION_FILE_DEFAULT_CONTENT_TYPE,
} from '@agimon-ai/po-contract/sessionFiles';
import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';

import { attachmentName, RETENTION_MS } from './names';
import type { SessionAttachment, SessionAttachmentContent, SessionAttachmentHost } from './type';

/**
 * Where composer attachments live on the host, so a tool can be handed one by path.
 *
 * Each upload gets its own random directory under the session's root, which keeps
 * two files with the same name apart and lets the original name survive. The
 * directory is owner-only because an attachment is whatever the user dropped in.
 * The host's `PoAttachmentFiles` does the disk work; a host without one refuses.
 */

export type { SessionAttachment, SessionAttachmentContent, SessionAttachmentHost } from './type';

/** Throws for an id whose directory would be the attachment root itself or its parent. */
export function sessionAttachmentRoot(sessionId: string, host: SessionAttachmentHost): string {
  const directory = safeName(sessionId);
  if (directory === '' || directory === '.' || directory === '..')
    throw new Error('This session id cannot hold attachments.');
  const { environment, homeDirectory, path } = host;
  return path.join(piAgentDirectory(environment, homeDirectory, path), 'po-attachments', directory);
}

/** Stores one attachment and returns where it landed. Written through a temporary file, then renamed. */
export async function writeSessionAttachment(
  sessionId: string,
  name: string,
  bytes: Uint8Array,
  host: SessionAttachmentHost,
  files: PoAttachmentFiles | undefined,
): Promise<SessionAttachment> {
  const root = sessionAttachmentRoot(sessionId, host);
  if (files === undefined) throw new Error('Session attachments are unsupported on this host.');
  const fileName = attachmentName(name);
  const target = await files.store(root, fileName, bytes, RETENTION_MS);
  return {
    path: target,
    name: fileName,
    size: bytes.byteLength,
    mimeType:
      SESSION_FILE_CONTENT_TYPES[host.path.extname(fileName).toLowerCase()] ?? SESSION_FILE_DEFAULT_CONTENT_TYPE,
  };
}

/**
 * Reads one stored attachment of this session, contained to its attachment root by the host. Undefined when the file
 * is missing, expired past the retention, or outside the root. Throws when the host cannot read attachments.
 */
export async function readSessionAttachment(
  sessionId: string,
  requestedPath: string,
  host: SessionAttachmentHost,
  files: PoAttachmentFiles | undefined,
  range?: string,
): Promise<SessionAttachmentContent | undefined> {
  const root = sessionAttachmentRoot(sessionId, host);
  if (files?.read === undefined) throw new Error('Reading session attachments is unsupported on this host.');
  const content = await files.read(root, requestedPath, range);
  if (content === undefined) return undefined;
  return {
    ...content,
    mimeType:
      SESSION_FILE_CONTENT_TYPES[host.path.extname(requestedPath).toLowerCase()] ?? SESSION_FILE_DEFAULT_CONTENT_TYPE,
  };
}
