// The provider image fitter resizes in workerd: po-core's index.edge.ts loads pi-durable's Photon
// build, whose wasm the edge pipeline ships next to the bundle as a compiled module.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

import { build } from 'tsdown';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';

const out = fs.mkdtempSync(path.join(os.tmpdir(), 'po-edge-images-'));
let server: TestHarness;

/** A flat grayscale PNG; PNG stores its width at byte 16. */
function png(width: number, height: number): string {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const chunkBytes = Buffer.alloc(body.length + 8);
    chunkBytes.writeUInt32BE(data.length, 0);
    body.copy(chunkBytes, 4);
    chunkBytes.writeUInt32BE(crc32(body), body.length + 4);
    return chunkBytes;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth, grayscale
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc((width + 1) * height))),
    chunk('IEND', Buffer.alloc(0)),
  ]).toString('base64');
}

beforeAll(async () => {
  await build({
    entry: { worker: path.resolve(import.meta.dirname, 'fixtures/providerImages/entry.ts') },
    outDir: out,
    config: false,
    clean: true,
    dts: false,
    format: 'esm',
    platform: 'neutral',
    logLevel: 'silent',
    ...edgeInputOptions([]),
  });
  fs.writeFileSync(
    path.join(out, 'wrangler.json'),
    JSON.stringify({
      name: 'po-edge-images',
      main: 'worker.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
    }),
  );
  server = createTestHarness({ root: out, workers: [{ configPath: 'wrangler.json' }] });
  await server.listen();
});

afterAll(async () => {
  await server?.close();
  fs.rmSync(out, { recursive: true, force: true });
});

describe('provider images in workerd', () => {
  it('ships the Photon wasm as a module next to the bundle', () => {
    expect(fs.existsSync(path.join(out, 'photon_rs_bg.wasm'))).toBe(true);
    expect(fs.readFileSync(path.join(out, 'worker.js'), 'utf8')).toContain('from "./photon_rs_bg.wasm"');
  });

  it('fits an oversized image within 2000px and keeps a small one', async () => {
    const fitted = async (data: string) => {
      const response = await server.fetch('/', {
        method: 'POST',
        body: JSON.stringify({ data, mimeType: 'image/png' }),
      });
      return (await response.json()) as { data: string; mimeType: string };
    };
    const large = await fitted(png(3438, 20));
    expect(large.mimeType).toBe('image/png');
    expect(Buffer.from(large.data, 'base64').readUInt32BE(16)).toBe(2000);
    const small = png(10, 10);
    expect((await fitted(small)).data).toBe(small);
  });
});
