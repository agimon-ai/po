import { Effect, Path } from 'effect';
import { expect, it, vi } from 'vitest';

import {
  r2AttachmentFiles,
  readSessionAttachment,
  sessionAttachmentRoot,
  writeSessionAttachment,
} from '../../src/exports/attachments';
const host = { environment: {}, homeDirectory: '/', path: Effect.runSync(Effect.provide(Path.Path, Path.layer)) };
const scope = { orgId: 'org', workspaceId: 'ws', sessionId: 'session' };
const week = 604800000;
const bytes = new Uint8Array([1, 2, 3]);
function fixture() {
  const publish = vi.fn(async () => {});
  const head = vi.fn(async () => ({ uploaded: new Date(), size: 3, etag: 'version' }));
  const read = vi.fn(async (_key: string, _etag: string, start: number, length: number) =>
    bytes.slice(start, start + length),
  );
  return { files: r2AttachmentFiles(scope, { publish, head, read }), publish, head, read };
}
it('publishes private sanitized names and serves version-bound ranges', async () => {
  const { files, publish, read } = fixture();
  const before = Date.now();
  const stored = await writeSessionAttachment('session', '../a\\b\u0000.PDF', bytes, host, files);
  expect(stored).toMatchObject({ name: 'ab.PDF', mimeType: 'application/pdf', size: 3 });
  const relative = stored.path.slice('/po-attachments/session/'.length);
  const key = 'v2/orgs/org/workspaces/ws/sessions/session/attachments/' + relative;
  expect(publish).toHaveBeenCalledWith(key, bytes, expect.any(Number));
  const expiry = publish.mock.calls.flat().at(-1);
  expect(expiry).toBeGreaterThanOrEqual(before + week);
  expect(expiry).toBeLessThanOrEqual(Date.now() + week);
  const get = (range: string) => readSessionAttachment('session', stored.path, host, files, range);
  expect(await get('bytes=1-1')).toMatchObject({
    status: 206,
    range: { start: 1, end: 1 },
    bytes: bytes.slice(1, 2),
    mimeType: 'application/pdf',
  });
  expect(read).toHaveBeenCalledWith(key, 'version', 1, 1);
  expect(await get('bytes=-2')).toMatchObject({ bytes: bytes.slice(1) });
  expect(await get('bytes=3-')).toMatchObject({ status: 416, size: 3 });
  expect(read).toHaveBeenCalledTimes(2);
  expect(await get('bytes=0-1,2-')).toMatchObject({ status: 200, bytes });
  expect(await readSessionAttachment('session', relative, host, files)).toMatchObject({ status: 200 });
});
it('rejects foreign or malformed scopes before touching storage', async () => {
  const { files, publish, head } = fixture();
  expect(() => r2AttachmentFiles({ ...scope, orgId: '../org' }, fixture())).toThrow();
  expect(() => sessionAttachmentRoot('../session', host)).toThrow();
  await expect(writeSessionAttachment('other', 'file', bytes, host, files)).rejects.toThrow();
  expect(publish).not.toHaveBeenCalled();
  for (const path of ['/po-attachments/session2/id/file', '../file', 'id/..', 'id/a/b', 'id/a\\b'])
    expect(await readSessionAttachment('session', path, host, files)).toBeUndefined();
  expect(head).not.toHaveBeenCalled();
  await expect(writeSessionAttachment('session', 'file', bytes, host, undefined)).rejects.toThrow();
  await expect(readSessionAttachment('session', 'file', host, undefined)).rejects.toThrow();
});
it('does not fetch expired bytes or return truncated ranges', async () => {
  const { files, head, read } = fixture();
  head.mockResolvedValueOnce({ uploaded: new Date(Date.now() - week), size: 3, etag: 'old' });
  expect(await readSessionAttachment('session', 'id/file', host, files)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  read.mockResolvedValueOnce(new Uint8Array());
  await expect(readSessionAttachment('session', 'id/file', host, files, 'bytes=0-1')).rejects.toThrow(
    'length mismatch',
  );
});
