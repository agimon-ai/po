import type { PoAttachmentFiles } from '@agimon-ai/po-contract';

import { attachmentName, RETENTION_MS } from './names';

/** Host owns ledger-backed exclusive publication and scheduled deletion at expiry. */
interface AttachmentObjects {
  publish(key: string, bytes: Uint8Array, expiresAt: number): Promise<void>;
  head(key: string): Promise<{ size: number; etag: string; uploaded: Date } | null>;
  read(key: string, etag: string, offset: number, length: number): Promise<Uint8Array | undefined>;
}
/** One `bytes=` range resolved against `size`: offsets, 'unsatisfiable', or undefined to read whole. */
function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | 'unsatisfiable' | undefined {
  const match = header === undefined ? null : /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (match === null) return undefined;
  const [, first = '', last = ''] = match;
  if (first === '' && last === '') return undefined;
  if (first === '') {
    const suffix = Number(last);
    if (suffix === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  const end = last === '' ? size - 1 : Math.min(Number(last), size - 1);
  if (start >= size || end < start) return 'unsatisfiable';
  return { start, end };
}
const ID = /^[A-Za-z0-9_-]{1,128}$/u;
/** Bind only to the admitted host scope, never to request-supplied IDs. */
export function r2AttachmentFiles(
  scope: { orgId: string; workspaceId: string; sessionId: string },
  objects: AttachmentObjects,
): PoAttachmentFiles {
  const { orgId, workspaceId, sessionId } = scope;
  if (![orgId, workspaceId, sessionId].every((id) => typeof id === 'string' && ID.test(id)))
    throw new Error('Invalid attachment scope');
  const root = '/po-attachments/' + sessionId;
  const prefix = 'v2/orgs/' + orgId + '/workspaces/' + workspaceId + '/sessions/' + sessionId + '/attachments/';
  return {
    async store(directory, name, bytes, retentionMs) {
      if (directory !== root || attachmentName(name) !== name || retentionMs !== RETENTION_MS)
        throw new Error('Invalid attachment upload');
      const relative = crypto.randomUUID() + '/' + name;
      await objects.publish(prefix + relative, bytes, Date.now() + RETENTION_MS);
      return root + '/' + relative;
    },
    async read(directory, target, header) {
      if (directory !== root) return undefined;
      const relative = target.startsWith(root + '/') ? target.slice(root.length + 1) : target;
      const parts = relative.split('/');
      const [id = '', name = ''] = parts;
      if (parts.length !== 2 || !ID.test(id) || attachmentName(name) !== name) return undefined;
      const key = prefix + relative;
      const row = await objects.head(key);
      if (!row || !(row.uploaded.getTime() + RETENTION_MS > Date.now())) return undefined;
      const { size } = row;
      const range = parseRange(header, size);
      if (range === 'unsatisfiable') return { status: 416, size, bytes: new Uint8Array() };
      const length = range ? range.end - range.start + 1 : size;
      const bytes = length === 0 ? new Uint8Array() : await objects.read(key, row.etag, range?.start ?? 0, length);
      if (!bytes) return undefined;
      if (bytes.length !== length) throw new Error('Attachment length mismatch');
      return range ? { status: 206, range, size, bytes } : { status: 200, size, bytes };
    },
  };
}
