import { gzipSync } from 'node:zlib';

import { describe, expect, it, vi } from 'vitest';

import {
  archiveIntegrity,
  fetchVerifiedPluginArchive,
  marketplaceOrigin,
  readBoundedBody,
  verifiedArchiveFiles,
} from '../../src/services/verifiedArchive';

function archive(entries: { path: string; body?: string; type?: string }[]) {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const body = Buffer.from(entry.body ?? '');
    const header = Buffer.alloc(512);
    header.write(entry.path);
    header.write('0000644\0', 100);
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    header.fill(32, 148, 156);
    header.write(entry.type ?? '0', 156);
    header.write('ustar\0', 257);
    header.write(
      `${header
        .reduce((sum, byte) => sum + byte, 0)
        .toString(8)
        .padStart(6, '0')}\0 `,
      148,
    );
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}
const manifest = { path: 'package/package.json', body: '{"name":"@submitter/plugin","version":"1.2.3"}' };

describe('verified package acquisition', () => {
  it('derives a registry URL and verifies identity before returning files', async () => {
    const bytes = archive([manifest, { path: 'package/skills/demo/SKILL.md', body: 'Useful skill' }]);
    const fetch = vi.fn(async () => new Response(bytes));
    const result = await fetchVerifiedPluginArchive({
      registry: 'https://market.example/registry',
      name: '@submitter/plugin',
      version: '1.2.3',
      integrity: await archiveIntegrity(bytes),
      fetch,
    });
    expect(fetch).toHaveBeenCalledWith(
      'https://market.example/registry/@submitter/plugin/-/plugin-1.2.3.tgz',
      expect.objectContaining({ redirect: 'error', credentials: 'omit' }),
    );
    expect(new TextDecoder().decode(result.files.get('skills/demo/SKILL.md'))).toBe('Useful skill');
  });
  it('rejects changed bytes and wrong package identity', async () => {
    const bytes = archive([manifest]);
    await expect(verifiedArchiveFiles(bytes, `sha512-${Buffer.alloc(64).toString('base64')}`)).rejects.toThrow(
      'integrity',
    );
    await expect(
      fetchVerifiedPluginArchive({
        registry: 'https://example.test/registry',
        name: '@other/plugin',
        version: '1.2.3',
        integrity: await archiveIntegrity(bytes),
        fetch: async () => new Response(bytes),
      }),
    ).rejects.toThrow('target mismatch');
  });
  it.each([
    { path: 'package/../../escape', body: 'bad' },
    { path: 'package/a\\b', body: 'bad' },
    { path: 'elsewhere/file', body: 'bad' },
    { path: 'package/link', type: '2' },
    { path: 'package/package.json', body: '{}' },
  ])('rejects unsafe, linked, and duplicate archive entries: $path', async (entry) => {
    const bytes = archive([manifest, entry]);
    await expect(verifiedArchiveFiles(bytes, await archiveIntegrity(bytes))).rejects.toThrow();
  });
  it('rejects corrupt tar checksums, truncation, oversized entries and gzip bombs', async () => {
    const bytes = archive([{ ...manifest, body: 'x'.repeat(8 * 1024 * 1024 + 1) }]);
    await expect(verifiedArchiveFiles(bytes, await archiveIntegrity(bytes))).rejects.toThrow('oversized');
    const truncated = gzipSync(Buffer.alloc(512, 1));
    await expect(verifiedArchiveFiles(truncated, await archiveIntegrity(truncated))).rejects.toThrow();
    const bomb = gzipSync(Buffer.alloc(64 * 1024 * 1024 + 1));
    await expect(verifiedArchiveFiles(bomb, await archiveIntegrity(bomb))).rejects.toThrow('size limit');
  });
  it('opts in exact compiled WASM assets without raising ordinary archive defaults', async () => {
    const body = 'x'.repeat(20 * 1024 * 1024);
    const bytes = archive([manifest, { path: 'package/grid.wasm', body }]);
    const pin = await archiveIntegrity(bytes);
    await expect(verifiedArchiveFiles(bytes, pin)).rejects.toThrow('oversized');
    const compiledWasm = { paths: ['grid.wasm'], fileBytes: 24 * 1024 * 1024 };
    const files = await verifiedArchiveFiles(bytes, pin, { compiledWasm });
    expect(files.get('grid.wasm')?.byteLength).toBe(body.length);
    await expect(
      verifiedArchiveFiles(bytes, pin, {
        compiledWasm: { paths: ['other.wasm'], fileBytes: compiledWasm.fileBytes },
      }),
    ).rejects.toThrow('oversized');
    await expect(
      verifiedArchiveFiles(bytes, pin, {
        compiledWasm: { paths: ['grid.wasm'], fileBytes: 10 * 1024 * 1024 },
      }),
    ).rejects.toThrow('oversized');
    await expect(verifiedArchiveFiles(bytes, pin, { compiledWasm, expandedBytes: 1024 })).rejects.toThrow('size limit');
    await expect(verifiedArchiveFiles(bytes, pin, { compiledWasm, archiveBytes: 1024 })).rejects.toThrow('integrity');
    const js = archive([manifest, { path: 'package/server.js', body }]);
    await expect(verifiedArchiveFiles(js, await archiveIntegrity(js), { compiledWasm })).rejects.toThrow('oversized');
    await expect(
      verifiedArchiveFiles(js, await archiveIntegrity(js), {
        compiledWasm: { paths: ['server.js'], fileBytes: compiledWasm.fileBytes },
      }),
    ).rejects.toThrow('policy');
  });
  it.each(['../grid.wasm', '/grid.wasm', 'a\\\\grid.wasm', 'grid.wasm.js'])(
    'rejects unsafe WASM policy %s',
    async (path) => {
      const bytes = archive([manifest]);
      await expect(
        verifiedArchiveFiles(bytes, await archiveIntegrity(bytes), {
          compiledWasm: { paths: [path], fileBytes: 32 * 1024 * 1024 },
        }),
      ).rejects.toThrow('policy');
    },
  );
  it('caps opted-in WASM files at 32 MiB even if a caller requests more', async () => {
    const bytes = archive([manifest, { path: 'package/grid.wasm', body: 'x'.repeat(32 * 1024 * 1024 + 1) }]);
    await expect(
      verifiedArchiveFiles(bytes, await archiveIntegrity(bytes), {
        compiledWasm: { paths: ['grid.wasm'], fileBytes: 64 * 1024 * 1024 },
      }),
    ).rejects.toThrow('oversized');
  });
  it('bounds bodies even without content-length and cancels the reader', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(5));
      },
      cancel,
    });
    await expect(readBoundedBody(body, 4)).rejects.toThrow('size limit');
    expect(cancel).toHaveBeenCalledOnce();
  });
  it.each([
    'http://example.test',
    'https://user:pass@example.test',
    'https://example.test/path',
    'https://example.test/?token=x',
    'https://example.test/#x',
  ])('rejects non-origin authority %s', (origin) => {
    expect(() => marketplaceOrigin(origin)).toThrow();
  });
});

it('honors stricter host limits before extraction and rejects invalid limits', async () => {
  const bytes = archive([manifest, { path: 'package/skills/demo/SKILL.md', body: 'x'.repeat(4096) }]);
  const pin = await archiveIntegrity(bytes);
  await expect(verifiedArchiveFiles(bytes, pin, { expandedBytes: 2048 })).rejects.toThrow('size limit');
  await expect(verifiedArchiveFiles(bytes, pin, { entries: 1 })).rejects.toThrow('Too many');
  await expect(verifiedArchiveFiles(bytes, pin, { fileBytes: 1024 })).rejects.toThrow('oversized');
  await expect(verifiedArchiveFiles(bytes, pin, { expandedBytes: -1 })).rejects.toThrow('Invalid');
});
