import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createNodeFileGuard } from '../../src/services/studioHost';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const ALT_PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03, 0x04]);

describe('Studio file guard', () => {
  let root: string;
  let outside: string;
  const testFileGuard = (overrides?: { platform?: string; maxAssetBytes?: number }) => {
    const nodePlatform = createNodePlatform();
    return createNodeFileGuard({
      path: nodePlatform.path,
      fs: nodePlatform.env(root),
      platform: overrides?.platform ?? nodePlatform.hostProcess.platform,
      guardedFiles: nodePlatform.guardedFiles,
      ...(overrides?.maxAssetBytes === undefined ? {} : { maxAssetBytes: overrides.maxAssetBytes }),
    });
  };

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'po-nodehost-ws-')));
    outside = await realpath(await mkdtemp(join(tmpdir(), 'po-nodehost-out-')));
    await mkdir(join(root, 'videos', 'launch'), { recursive: true });
    await writeFile(join(root, 'videos', 'launch', 'launch.hyperframes.html'), '<div>demo</div>');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  it('fails closed with 403 not_available on unsupported platforms', async () => {
    await writeFile(join(root, 'hero.png'), PNG_BYTES);
    const guard = testFileGuard({ platform: 'win32' });
    await expect(
      guard.importAssetFile({
        source: { scope: 'workspace', root, relative: 'hero.png' },
        destRoot: root,
        destParentSegments: ['videos', 'launch'],
        targetName: 'hero.png',
      }),
    ).rejects.toMatchObject({ status: 403, code: 'not_available' });
  });

  it('rejects SVG, HTML, magic-byte mismatch, and targetName family mismatch', async () => {
    const guard = testFileGuard();
    await writeFile(join(root, 'icon.svg'), '<svg></svg>');
    await writeFile(join(root, 'page.html'), '<html></html>');
    await writeFile(join(root, 'fake.png'), 'not really png bytes');
    await writeFile(join(root, 'real.png'), PNG_BYTES);

    await expect(
      guard.importAssetFile({
        source: { scope: 'workspace', root, relative: 'icon.svg' },
        destRoot: root,
        destParentSegments: ['videos', 'launch'],
        targetName: 'icon.svg',
      }),
    ).rejects.toMatchObject({ status: 415, code: 'unsupported_media' });

    await expect(
      guard.importAssetFile({
        source: { scope: 'workspace', root, relative: 'page.html' },
        destRoot: root,
        destParentSegments: ['videos', 'launch'],
        targetName: 'page.html',
      }),
    ).rejects.toMatchObject({ status: 415, code: 'unsupported_media' });

    await expect(
      guard.importAssetFile({
        source: { scope: 'workspace', root, relative: 'fake.png' },
        destRoot: root,
        destParentSegments: ['videos', 'launch'],
        targetName: 'fake.png',
      }),
    ).rejects.toMatchObject({ status: 415, code: 'unsupported_media' });

    await expect(
      guard.importAssetFile({
        source: { scope: 'workspace', root, relative: 'real.png' },
        destRoot: root,
        destParentSegments: ['videos', 'launch'],
        targetName: 'real.mp4',
      }),
    ).rejects.toMatchObject({ status: 415, code: 'unsupported_media' });
  });

  it('rejects symlinked destination assets directory and symlinked source', async () => {
    const guard = testFileGuard();
    await writeFile(join(root, 'hero.png'), PNG_BYTES);
    await symlink(outside, join(root, 'videos', 'launch', 'assets'));

    await expect(
      guard.importAssetFile({
        source: { scope: 'workspace', root, relative: 'hero.png' },
        destRoot: root,
        destParentSegments: ['videos', 'launch'],
        targetName: 'hero.png',
      }),
    ).rejects.toMatchObject({ status: 403, code: 'not_available' });

    await rm(join(root, 'videos', 'launch', 'assets'));
    await writeFile(join(outside, 'secret.png'), PNG_BYTES);
    await symlink(join(outside, 'secret.png'), join(root, 'link.png'));

    await expect(
      guard.importAssetFile({
        source: { scope: 'workspace', root, relative: 'link.png' },
        destRoot: root,
        destParentSegments: ['videos', 'launch'],
        targetName: 'link.png',
      }),
    ).rejects.toMatchObject({ status: 403, code: 'not_available' });
  });

  it('returns already_present for byte-identical destination and 409 with suggestedName on conflict', async () => {
    const guard = testFileGuard();
    await writeFile(join(root, 'hero.png'), PNG_BYTES);
    await writeFile(join(root, 'alt.png'), ALT_PNG_BYTES);

    const first = await guard.importAssetFile({
      source: { scope: 'workspace', root, relative: 'hero.png' },
      destRoot: root,
      destParentSegments: ['videos', 'launch'],
      targetName: 'hero.png',
    });
    expect(first).toEqual({ status: 'copied', kind: 'image', size: PNG_BYTES.byteLength });

    const same = await guard.importAssetFile({
      source: { scope: 'workspace', root, relative: 'hero.png' },
      destRoot: root,
      destParentSegments: ['videos', 'launch'],
      targetName: 'hero.png',
    });
    expect(same).toEqual({ status: 'already_present', kind: 'image', size: PNG_BYTES.byteLength });

    await expect(
      guard.importAssetFile({
        source: { scope: 'workspace', root, relative: 'alt.png' },
        destRoot: root,
        destParentSegments: ['videos', 'launch'],
        targetName: 'hero.png',
      }),
    ).rejects.toMatchObject({ status: 409, code: 'asset_conflict', suggestedName: 'hero-2.png' });
  });

  it('sorts assets and renders newest-first before capping and skips symlinks', async () => {
    const guard = testFileGuard();
    const assetsDir = join(root, 'videos', 'launch', 'assets');
    const rendersDir = join(root, 'videos', 'launch', 'renders');
    await mkdir(assetsDir, { recursive: true });
    await mkdir(rendersDir, { recursive: true });

    const oldTime = new Date('2026-01-01T00:00:00.000Z');
    const midTime = new Date('2026-06-01T00:00:00.000Z');
    const newTime = new Date('2026-12-01T00:00:00.000Z');

    await writeFile(join(assetsDir, 'a-old.png'), PNG_BYTES);
    await utimes(join(assetsDir, 'a-old.png'), oldTime, oldTime);
    await writeFile(join(assetsDir, 'b-mid.png'), PNG_BYTES);
    await utimes(join(assetsDir, 'b-mid.png'), midTime, midTime);
    await writeFile(join(assetsDir, 'c-new.png'), PNG_BYTES);
    await utimes(join(assetsDir, 'c-new.png'), newTime, newTime);
    await symlink(join(assetsDir, 'c-new.png'), join(assetsDir, 'd-link.png'));

    await writeFile(join(rendersDir, 'r-old.mp4'), 'mp4');
    await utimes(join(rendersDir, 'r-old.mp4'), oldTime, oldTime);
    await writeFile(join(rendersDir, 'r-mid.mp4'), 'mp4');
    await utimes(join(rendersDir, 'r-mid.mp4'), midTime, midTime);
    await writeFile(join(rendersDir, 'r-new.mp4'), 'mp4');
    await utimes(join(rendersDir, 'r-new.mp4'), newTime, newTime);

    const listed = await Effect.runPromise(
      guard.listProjectMedia({
        root,
        dir: join(root, 'videos', 'launch'),
        compositionFile: 'launch.hyperframes.html',
        maxEntries: 2,
      }),
    );
    expect(listed.sourceSha256).toHaveLength(64);
    expect(listed.assetsTruncated).toBe(true);
    expect(listed.assets.map((a) => a.name)).toEqual(['c-new.png', 'b-mid.png']);
    expect(listed.rendersTruncated).toBe(true);
    expect(listed.renders.map((r) => r.name)).toEqual(['r-new.mp4', 'r-mid.mp4']);
  });

  it('validates all supported media magic bytes and enforces the max asset size ceiling', async () => {
    const guard = testFileGuard({ maxAssetBytes: 32 });
    const samples: [string, Uint8Array, 'image' | 'video' | 'audio'][] = [
      ['a.jpg', new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), 'image'],
      ['b.webp', new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]), 'image'],
      ['c.gif', new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]), 'image'],
      ['d.mp4', new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]), 'video'],
      ['e.mov', new Uint8Array([0, 0, 0, 0x14, 0x6d, 0x6f, 0x6f, 0x76]), 'video'],
      ['f.webm', new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), 'video'],
      ['g.mp3', new Uint8Array([0x49, 0x44, 0x33, 0x04]), 'audio'],
      ['g2.mp3', new Uint8Array([0xff, 0xfb, 0x90, 0x00]), 'audio'],
      ['h.wav', new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]), 'audio'],
      ['i.m4a', new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]), 'audio'],
      ['j.ogg', new Uint8Array([0x4f, 0x67, 0x67, 0x53]), 'audio'],
    ];
    for (const [name, bytes, expectedKind] of samples) {
      await writeFile(join(root, name), bytes);
      const res = await guard.validateMediaSource({ scope: 'workspace', root, relative: name });
      expect(res.kind).toBe(expectedKind);
    }

    const oversized = new Uint8Array(64);
    oversized.set(PNG_BYTES, 0);
    await writeFile(join(root, 'big.png'), oversized);
    await expect(
      guard.importAssetFile({
        source: { scope: 'workspace', root, relative: 'big.png' },
        destRoot: root,
        destParentSegments: ['videos', 'launch'],
        targetName: 'big.png',
      }),
    ).rejects.toMatchObject({ status: 413, code: 'asset_too_large' });

    await expect(
      guard.validateMediaSource({ scope: 'workspace', root, relative: 'missing.png' }),
    ).rejects.toMatchObject({ status: 404, code: 'not_found' });
    await expect(guard.validateMediaSource({ scope: 'workspace', root, relative: 'bad.svg' })).rejects.toMatchObject({
      status: 415,
      code: 'unsupported_media',
    });
    await expect(
      testFileGuard({ platform: 'win32' }).validateMediaSource({
        scope: 'workspace',
        root,
        relative: 'a.jpg',
      }),
    ).rejects.toMatchObject({ status: 403, code: 'not_available' });
    await expect(
      guard.importAssetFile({
        source: { scope: 'workspace', root, relative: 'a.jpg' },
        destRoot: root,
        destParentSegments: ['videos', 'launch'],
        targetName: '../evil.jpg',
      }),
    ).rejects.toMatchObject({ status: 400 });

    const empty = await Effect.runPromise(
      guard.listProjectMedia({
        root,
        dir: join(root, 'videos', 'launch'),
        compositionFile: 'launch.hyperframes.html',
      }),
    );
    expect(empty.assets).toEqual([]);
    expect(empty.renders).toEqual([]);
  });
});
