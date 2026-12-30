import type { PoAttachmentFiles } from '@agimon-ai/po-contract';
import { SESSION_FILE_CONTENT_TYPES, SESSION_FILE_DEFAULT_CONTENT_TYPE } from '@agimon-ai/po-contract/sessionFiles';

import { attachmentName, RETENTION_MS } from './names';
import type { SessionAttachment, SessionAttachmentContent, SessionAttachmentHost } from './type';
export type { SessionAttachment, SessionAttachmentContent, SessionAttachmentHost } from './type';

export function sessionAttachmentRoot(sessionId: string, _host: SessionAttachmentHost): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(sessionId)) throw new Error('This session id cannot hold attachments.');
  return '/po-attachments/' + sessionId;
}
function mime(name: string) {
  const dot = name.lastIndexOf('.');
  return (
    (dot < 0 ? undefined : SESSION_FILE_CONTENT_TYPES[name.slice(dot).toLowerCase()]) ??
    SESSION_FILE_DEFAULT_CONTENT_TYPE
  );
}
export async function writeSessionAttachment(
  sessionId: string,
  name: string,
  bytes: Uint8Array,
  host: SessionAttachmentHost,
  files: PoAttachmentFiles | undefined,
): Promise<SessionAttachment> {
  const root = sessionAttachmentRoot(sessionId, host);
  if (!files) throw new Error('Session attachments are unsupported on this host.');
  const fileName = attachmentName(name);
  const path = await files.store(root, fileName, bytes, RETENTION_MS);
  return { path, name: fileName, size: bytes.byteLength, mimeType: mime(fileName) };
}
export async function readSessionAttachment(
  sessionId: string,
  requestedPath: string,
  host: SessionAttachmentHost,
  files: PoAttachmentFiles | undefined,
  range?: string,
): Promise<SessionAttachmentContent | undefined> {
  const root = sessionAttachmentRoot(sessionId, host);
  if (!files?.read) throw new Error('Reading session attachments is unsupported on this host.');
  const content = await files.read(root, requestedPath, range);
  return content && { ...content, mimeType: mime(requestedPath) };
}
