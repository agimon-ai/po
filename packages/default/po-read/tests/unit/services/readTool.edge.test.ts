import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import hostPath from 'node:path';
import { dirname, join } from 'node:path';

import type { PoHeadlessExecutionContext, PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import { computeFileTag } from '@agimon-ai/po-hashline/files';
import { createNodePlatform, NodeExecutionEnv } from '@agimon-ai/po-host-node';

const nodeHostCrypto = createNodePlatform().hostCrypto;
import { formatDimensionNote } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createHeadlessReadTool } from '../../../src/services/readTool';

// The shared read tool, run with the edge form of its host seam.
vi.mock('../../../src/services/readHost', async () => await import('../../../src/services/readHost/index.edge'));
const images = vi.hoisted(() => ({ resize: vi.fn() }));
vi.mock('@agimon-ai/po-core/images', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-core/images')>()),
  resizeImage: images.resize,
}));

let directory = '';
let home = '';

beforeEach(async () => {
  images.resize.mockReset();
  directory = await mkdtemp(join(tmpdir(), 'po-read-edge-'));
  home = await mkdtemp(join(tmpdir(), 'po-read-edge-home-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

function writeSettings(value: unknown): void {
  const filePath = join(home, '.po', 'agent', 'settings.json');
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(value));
}

async function read(params: Record<string, unknown>): Promise<PoHeadlessToolResult> {
  const tool = createHeadlessReadTool(new NodeExecutionEnv({ cwd: directory }), hostPath, nodeHostCrypto, {
    homeDirectory: home,
  });
  return tool.execute('call-1', params as never, undefined, undefined, {
    cwd: directory,
  } as PoHeadlessExecutionContext);
}

const text = (result: PoHeadlessToolResult): string =>
  result.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');

describe('read tool with the edge host', () => {
  it('reads exact-byte tagged text with anchors', async () => {
    const bytes = Buffer.from('first\nsecond\n', 'utf8');
    await writeFile(join(directory, 'sample.txt'), bytes);

    const output = text(await read({ path: 'sample.txt' }));

    expect(output).toContain(`@file sample.txt#${computeFileTag(bytes, nodeHostCrypto)}`);
    expect(output).toMatch(/^1#[a-z]{3}\|first$/mu);
    expect(output).toMatch(/^2#[a-z]{3}\|second$/mu);
  });

  it('cuts a long file at the line limit and says where to continue', async () => {
    const content = Array.from({ length: 2500 }, (_, index) => `row ${index + 1}`).join('\n');
    await writeFile(join(directory, 'long.txt'), content);

    const result = await read({ path: 'long.txt' });

    expect(text(result)).toContain('[Showing 1999 anchored lines. Use offset=2000 to continue.]');
    expect(result.details).toMatchObject({ truncation: { truncated: true, truncatedBy: 'lines' } });
  });

  it('uses the core resizer and tells the model how to map coordinates', async () => {
    images.resize.mockResolvedValue({
      data: 'c21hbGw=',
      mimeType: 'image/jpeg',
      originalWidth: 4000,
      originalHeight: 3000,
      width: 2000,
      height: 1500,
      wasResized: true,
    });
    await writeFile(join(directory, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    const result = await read({ path: 'shot.png' });

    expect(result.content.find((part) => part.type === 'image')).toMatchObject({
      data: 'c21hbGw=',
      mimeType: 'image/jpeg',
    });
    expect(text(result)).toContain(
      formatDimensionNote({
        data: 'c21hbGw=',
        mimeType: 'image/jpeg',
        originalWidth: 4000,
        originalHeight: 3000,
        width: 2000,
        height: 1500,
        wasResized: true,
      }) ?? '',
    );
  });

  it('keeps the original image when the machine turned resizing off', async () => {
    writeSettings({ images: { autoResize: false } });
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    await writeFile(join(directory, 'shot.png'), bytes);

    const result = await read({ path: 'shot.png' });

    expect(images.resize).not.toHaveBeenCalled();
    expect(result.content.find((part) => part.type === 'image')).toMatchObject({ data: bytes.toString('base64') });
  });

  it('says so when an image cannot be fitted instead of returning it oversized', async () => {
    images.resize.mockResolvedValue(null);
    await writeFile(join(directory, 'shot.png'), Buffer.from([1, 2, 3]));

    const result = await read({ path: 'shot.png' });

    expect(result.content.some((part) => part.type === 'image')).toBe(false);
    expect(text(result)).toContain('[Image omitted: could not be resized below the inline image size limit.]');
  });
});
