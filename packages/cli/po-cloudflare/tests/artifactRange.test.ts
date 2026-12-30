/// <reference types="@cloudflare/workers-types" />
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { expect, it, vi } from 'vitest';

import { createArtifactsApi } from '../../../foundations/po-artifact/src/services/artifactsApi';
import { artifactPath } from '../src/composition/artifactPath';
import { RoutedFileStore } from '../src/composition/computerFileStore';
import { DoFileSystem } from '../src/composition/doFileSystem';
import { R2FileStore } from '../src/composition/r2FileStore';
import { fileFixture } from './support/fileFixture';

vi.mock(
  '../../../foundations/po-artifact/src/services/artifactFiles',
  () => import('../../../foundations/po-artifact/src/services/artifactFiles/index.edge'),
);

it('returns 412 when R2 changes between HEAD and range GET even with identical metadata', async () => {
  const root = '/home/po/artifacts/s1';
  let version = 'physical-first';
  let race = false;
  const cancel = vi.fn();
  const bucket = {
    head: async () => ({ version, size: 4, etag: 'same', uploaded: new Date(1) }),
    get: async (_key: string, options: R2GetOptions) => {
      if (race) version = 'physical-second';
      return {
        version,
        size: 4,
        range: options.range,
        body: { cancel },
        arrayBuffer: async () => new TextEncoder().encode('ab').buffer,
      };
    },
  } as unknown as R2Bucket;
  const rows = new R2FileStore(bucket, root, 'dir/');
  const { files, database } = fileFixture();
  try {
    const fs = new DoFileSystem(new RoutedFileStore(files, [{ root, rows }]), root);
    const app = createArtifactsApi(artifactPath, root, { fs });
    const read = (etag?: string) =>
      app.request('/content?path=test.txt', { headers: { Range: 'bytes=0-1', ...(etag && { 'If-Match': etag }) } });
    const first = await read();
    expect(first.status).toBe(206);
    expect(await first.text()).toBe('ab');
    const tag = first.headers.get('etag')!;
    expect(tag).toMatch(/^"[a-f0-9]{64}"$/);
    race = true;
    expect((await read(tag)).status).toBe(412);
    expect(cancel).toHaveBeenCalledOnce();
    expect((await read(tag)).status).toBe(412);
    expect(cancel).toHaveBeenCalledOnce();
    expect((await read()).headers.get('etag')).not.toBe(tag);
  } finally {
    database.close();
  }
});

it('rejects stale validators for equal-size same-time DO replacements', async () => {
  const { files, database } = fileFixture();
  try {
    const fs = files.view();
    const app = createArtifactsApi(artifactPath, '/workspace', { fs });
    const write = async (value: string) => {
      expect((await fs.writeFile('test.txt', value, BACKGROUND_CONTEXT)).ok).toBe(true);
      database.exec("UPDATE po_fs_entries SET mtime_ms=1 WHERE path='/workspace/test.txt'");
    };
    await write('aa');
    const tag = (await app.request('/content?path=test.txt')).headers.get('etag')!;
    expect(tag).toMatch(/^"[a-f0-9]{64}"$/);
    await write('bb');
    const response = await app.request('/content?path=test.txt', { headers: { 'If-Match': tag } });
    expect(response.status).toBe(412);
  } finally {
    database.close();
  }
});
