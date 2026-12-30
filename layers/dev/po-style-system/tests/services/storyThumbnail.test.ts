import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DesignCheckFileSystem } from '../../src/services/designCheck/type';
import { createPreviewApi } from '../../src/services/previewApi';
import {
  buildStoryThumbnailFingerprint,
  STORY_THUMBNAIL_CACHE_NAMESPACE,
  STORY_THUMBNAIL_CACHE_VERSION,
  StoryThumbnailService,
} from '../../src/services/storyThumbnail';
import {
  resolveProjectSubsystem,
  storyComponentStem,
  StyleSystemCatalogService,
} from '../../src/services/styleSystemCatalog';
import { createNodeStoryPreviewService, nodeStyleSystemHost } from '../helpers/nodeHost';

function createNodeDesignFs(): DesignCheckFileSystem {
  return {
    realpath: (file) => fs.realpath(file),
    readdir: (directory, options) => fs.readdir(directory, options),
    lstat: (file) => fs.lstat(file),
    readFile: ((file: string, encoding?: 'utf8') =>
      encoding === undefined ? fs.readFile(file) : fs.readFile(file, encoding)) as DesignCheckFileSystem['readFile'],
  };
}

interface MemoryCacheEntry {
  digest: string;
  bytes: Uint8Array;
  contentType: string;
  byteLength: number;
  metadata?: string;
}

function createMemoryWorkspaceCache() {
  const store = new Map<string, MemoryCacheEntry>();
  const keyOf = (key: { namespace: string; version: number; fingerprint: string }) =>
    `${key.namespace}:v${key.version}:${key.fingerprint}`;
  const getOrCompute = vi.fn(
    async (
      key: { namespace: string; version: number; fingerprint: string },
      produce: (
        signal: AbortSignal,
      ) => Promise<{ bytes: Uint8Array; contentType: string; metadata?: string; cacheable?: boolean }>,
      options?: { signal?: AbortSignal },
    ) => {
      const id = keyOf(key);
      const existing = store.get(id);
      if (existing) {
        return { ...existing, bytes: new Uint8Array(existing.bytes), hit: true };
      }
      const value = await produce(options?.signal ?? new AbortController().signal);
      const bytes = new Uint8Array(value.bytes);
      const digest = sha256(bytes);
      const entry: MemoryCacheEntry = {
        digest,
        bytes,
        contentType: value.contentType,
        byteLength: bytes.byteLength,
        ...(value.metadata !== undefined ? { metadata: value.metadata } : {}),
      };
      if (value.cacheable !== false) store.set(id, entry);
      return { ...entry, bytes: new Uint8Array(bytes), hit: false };
    },
  );
  return {
    abiVersion: 1 as const,
    store,
    get: async (key: { namespace: string; version: number; fingerprint: string }) => {
      const existing = store.get(keyOf(key));
      return existing ? { ...existing, bytes: new Uint8Array(existing.bytes), hit: true } : undefined;
    },
    put: async (
      key: { namespace: string; version: number; fingerprint: string },
      value: { bytes: Uint8Array; contentType: string; metadata?: string; cacheable?: boolean },
    ) => {
      const bytes = new Uint8Array(value.bytes);
      const entry: MemoryCacheEntry = {
        digest: sha256(bytes),
        bytes,
        contentType: value.contentType,
        byteLength: bytes.byteLength,
        ...(value.metadata !== undefined ? { metadata: value.metadata } : {}),
      };
      if (value.cacheable !== false) store.set(keyOf(key), entry);
      return { ...entry, bytes: new Uint8Array(bytes), hit: false };
    },
    getOrCompute,
    invalidate: async (key: { namespace: string; version: number; fingerprint: string }) => {
      store.delete(keyOf(key));
    },
  };
}

let root: string;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'po-story-thumb-')));
  await fs.mkdir(path.join(root, 'apps/web/src'), { recursive: true });
  await fs.writeFile(
    path.join(root, 'style-system.config.yaml'),
    ['root: true', 'sharedComponentTags:', '  - style-system', ''].join(String.fromCharCode(10)),
  );
  await fs.writeFile(
    path.join(root, 'apps/web/style-system.config.yaml'),
    ['role: host', 'bundler: vite-react', 'type: tailwind', 'cssFiles:', '  - src/theme.css', ''].join(
      String.fromCharCode(10),
    ),
  );
  await fs.writeFile(path.join(root, 'apps/web/src/theme.css'), ':root { --po-fg: #111; }');
  await fs.writeFile(path.join(root, 'apps/web/src/Label.tsx'), 'export const Label = () => null;');
  await fs.writeFile(
    path.join(root, 'apps/web/src/Button.tsx'),
    ["import { Label } from './Label';", 'export const Button = () => Label();'].join(String.fromCharCode(10)),
  );
  await fs.writeFile(
    path.join(root, 'apps/web/src/Button.stories.tsx'),
    [
      "import { Button } from './Button';",
      "export default { title: 'UI/Button', tags: ['style-system'] };",
      'export const Primary = () => Button();',
    ].join(String.fromCharCode(10)),
  );
  await fs.writeFile(path.join(root, 'apps/web/src/unrelated.txt'), 'hello');
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe('resolveProjectSubsystem', () => {
  it('follows config.subsystem.id > config.brand > appPath and ignores preset names', () => {
    expect(
      resolveProjectSubsystem({
        appPath: 'layers/agent/po-task',
        settings: { preset: 'po-plugin', brand: 'boomlink', subsystem: { id: 'tasks', label: 'Tasks' } },
      }),
    ).toEqual({ id: 'tasks', label: 'Tasks', source: 'config', brand: 'boomlink' });

    expect(
      resolveProjectSubsystem({
        appPath: 'apps/mobile/boomlink',
        settings: { preset: 'native-app', brand: 'boomlink' },
      }),
    ).toEqual({ id: 'boomlink', label: 'boomlink', source: 'brand', brand: 'boomlink' });

    expect(
      resolveProjectSubsystem({
        appPath: 'layers/agent/po-task',
        settings: { preset: 'po-plugin' },
      }),
    ).toEqual({ id: 'layers/agent/po-task', label: 'po-task', source: 'project' });
  });

  it('computes canonical componentStem for web and native stories', () => {
    expect(storyComponentStem('packages/ui/src/Button.stories.tsx')).toBe('packages/ui/src/Button');
    expect(storyComponentStem('packages/ui/src/Button.native.stories.tsx')).toBe('packages/ui/src/Button');
  });
});

describe('StoryThumbnailService', () => {
  it('reuses cached thumbnails across sessions and restarts with zero rerenders', async () => {
    const designFs = createNodeDesignFs();
    const cache = createMemoryWorkspaceCache();
    const renderFrame = vi.fn(async () => new Uint8Array([9, 8, 7]));
    const fakeEncode = vi.fn(async () => ({
      bytes: new Uint8Array([1, 2, 3, 4]),
      contentType: 'image/webp' as const,
      format: 'webp' as const,
      width: 144,
      height: 92,
    }));

    const catalog1 = new StyleSystemCatalogService(root, designFs, undefined, { host: nodeStyleSystemHost });
    const service1 = new StoryThumbnailService({
      workspaceRoot: root,
      fs: designFs,
      path,
      readCatalog: (signal) => catalog1.read({}, signal),
      renderFrame,
      workspaceCache: () => cache,
      encode: fakeEncode,
    });

    const first = await service1.getThumbnail({
      storyPath: 'apps/web/src/Button.stories.tsx',
      appPath: 'apps/web',
      exportName: 'Primary',
    });
    expect(first.cacheStatus).toBe('miss');
    expect(first.contentType).toBe('image/webp');
    expect(renderFrame).toHaveBeenCalledTimes(1);
    expect(cache.getOrCompute).toHaveBeenCalledWith(
      expect.objectContaining({
        namespace: STORY_THUMBNAIL_CACHE_NAMESPACE,
        version: STORY_THUMBNAIL_CACHE_VERSION,
      }),
      expect.any(Function),
      expect.any(Object),
    );

    // Simulate a second session / host restart reading the same workspace cache.
    const catalog2 = new StyleSystemCatalogService(root, designFs, undefined, { host: nodeStyleSystemHost });
    const service2 = new StoryThumbnailService({
      workspaceRoot: root,
      fs: designFs,
      path,
      readCatalog: (signal) => catalog2.read({}, signal),
      renderFrame,
      workspaceCache: () => cache,
      encode: fakeEncode,
    });
    const second = await service2.getThumbnail({
      storyPath: 'apps/web/src/Button.stories.tsx',
      appPath: 'apps/web',
      exportName: 'Primary',
    });
    expect(second.cacheStatus).toBe('hit');
    expect(second.digest).toBe(first.digest);
    expect(renderFrame).toHaveBeenCalledTimes(1);

    // Unrelated file edit keeps cache hit.
    await fs.writeFile(path.join(root, 'apps/web/src/unrelated.txt'), 'changed');
    const unrelated = await service2.getThumbnail({
      storyPath: 'apps/web/src/Button.stories.tsx',
      appPath: 'apps/web',
      exportName: 'Primary',
    });
    expect(unrelated.cacheStatus).toBe('hit');
    expect(renderFrame).toHaveBeenCalledTimes(1);

    // Transitive dependency edit invalidates fingerprint and triggers rerender.
    await fs.writeFile(path.join(root, 'apps/web/src/Label.tsx'), 'export const Label = () => "v2";');
    const transitive = await service2.getThumbnail({
      storyPath: 'apps/web/src/Button.stories.tsx',
      appPath: 'apps/web',
      exportName: 'Primary',
    });
    expect(transitive.cacheStatus).toBe('miss');
    expect(renderFrame).toHaveBeenCalledTimes(2);

    // Theme CSS edit invalidates fingerprint and triggers rerender.
    await fs.writeFile(path.join(root, 'apps/web/src/theme.css'), ':root { --po-fg: #222; }');
    const themed = await service2.getThumbnail({
      storyPath: 'apps/web/src/Button.stories.tsx',
      appPath: 'apps/web',
      exportName: 'Primary',
    });
    expect(themed.cacheStatus).toBe('miss');
    expect(renderFrame).toHaveBeenCalledTimes(3);

    // Project config edit invalidates fingerprint and triggers rerender.
    await fs.writeFile(
      path.join(root, 'apps/web/style-system.config.yaml'),
      [
        'role: host',
        'bundler: vite-react',
        'type: tailwind',
        'cssFiles:',
        '  - src/theme.css',
        'subsystem:',
        '  id: web-app',
        '',
      ].join(String.fromCharCode(10)),
    );
    const configChanged = await service2.getThumbnail({
      storyPath: 'apps/web/src/Button.stories.tsx',
      appPath: 'apps/web',
      exportName: 'Primary',
    });
    expect(configChanged.cacheStatus).toBe('miss');
    expect(renderFrame).toHaveBeenCalledTimes(4);
  });

  it('bypasses persisted cache when provenance has an unresolved local import', async () => {
    await fs.writeFile(
      path.join(root, 'apps/web/src/Button.tsx'),
      ["import { Missing } from './DoesNotExist';", 'export const Button = () => Missing();'].join(
        String.fromCharCode(10),
      ),
    );
    const designFs = createNodeDesignFs();
    const cache = createMemoryWorkspaceCache();
    const catalog = new StyleSystemCatalogService(root, designFs, undefined, { host: nodeStyleSystemHost });
    const service = new StoryThumbnailService({
      workspaceRoot: root,
      fs: designFs,
      path,
      readCatalog: (signal) => catalog.read({}, signal),
      renderFrame: async () => new Uint8Array([1]),
      workspaceCache: () => cache,
      encode: async () => ({
        bytes: new Uint8Array([5, 6]),
        contentType: 'image/webp',
        format: 'webp',
        width: 144,
        height: 92,
      }),
    });

    const result = await service.getThumbnail({
      storyPath: 'apps/web/src/Button.stories.tsx',
      appPath: 'apps/web',
      exportName: 'Primary',
    });
    expect(result.cacheStatus).toBe('bypass');
    expect(cache.getOrCompute).not.toHaveBeenCalled();
    expect(cache.store.size).toBe(0);
  });

  it('runs background thumbnail renders sequentially at concurrency 1 and honors abort', async () => {
    const designFs = createNodeDesignFs();
    const catalog = new StyleSystemCatalogService(root, designFs, undefined, { host: nodeStyleSystemHost });
    let running = 0;
    let peak = 0;
    const renderFrame = vi.fn(async () => {
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 15));
      running--;
      return new Uint8Array([1]);
    });
    const encode = async () => ({
      bytes: new Uint8Array([7]),
      contentType: 'image/png' as const,
      format: 'png' as const,
      width: 144,
      height: 92,
    });
    const serviceA = new StoryThumbnailService({
      workspaceRoot: root,
      fs: designFs,
      path,
      readCatalog: (signal) => catalog.read({}, signal),
      renderFrame,
      encode,
    });
    const serviceB = new StoryThumbnailService({
      workspaceRoot: root,
      fs: designFs,
      path,
      readCatalog: (signal) => catalog.read({}, signal),
      renderFrame,
      encode,
    });

    const request = {
      storyPath: 'apps/web/src/Button.stories.tsx',
      appPath: 'apps/web',
      exportName: 'Primary',
    };
    const [a, b, c] = await Promise.all([
      serviceA.getThumbnail(request),
      serviceB.getThumbnail(request),
      serviceA.getThumbnail(request),
    ]);
    expect(peak).toBe(1);
    expect(a.contentType).toBe('image/png');
    expect(b.contentType).toBe('image/png');
    expect(c.contentType).toBe('image/png');

    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(serviceA.getThumbnail(request, controller.signal)).rejects.toThrow('cancelled');
  });

  it('rejects untrusted workspaces with 503', async () => {
    const designFs = createNodeDesignFs();
    const catalog = new StyleSystemCatalogService(root, designFs, undefined, { host: nodeStyleSystemHost });
    const service = new StoryThumbnailService({
      workspaceRoot: root,
      fs: designFs,
      path,
      readCatalog: (signal) => catalog.read({}, signal),
      renderFrame: async () => new Uint8Array([1]),
      trusted: () => false,
    });
    await expect(
      service.getThumbnail({
        storyPath: 'apps/web/src/Button.stories.tsx',
        appPath: 'apps/web',
        exportName: 'Primary',
      }),
    ).rejects.toMatchObject({ status: 503 });
  });

  it('serves GET /thumbnail with caching headers, 304 ETag handling, and strict validation', async () => {
    const designFs = createNodeDesignFs();
    const cache = createMemoryWorkspaceCache();
    const catalog = new StyleSystemCatalogService(root, designFs, undefined, { host: nodeStyleSystemHost });
    const thumbnails = new StoryThumbnailService({
      workspaceRoot: root,
      fs: designFs,
      path,
      readCatalog: (signal) => catalog.read({}, signal),
      renderFrame: async () => new Uint8Array([1, 2]),
      workspaceCache: () => cache,
      encode: async () => ({
        bytes: new Uint8Array([10, 20, 30]),
        contentType: 'image/webp',
        format: 'webp',
        width: 144,
        height: 92,
      }),
    });
    const app = createPreviewApi(createNodeStoryPreviewService(root), undefined, undefined, thumbnails);

    expect((await app.request('/thumbnail')).status).toBe(400);
    expect(
      (
        await app.request(
          '/thumbnail?storyPath=apps/web/src/Button.stories.tsx&appPath=apps/web&exportName=Primary&extra=1',
        )
      ).status,
    ).toBe(400);
    expect(
      (await app.request('/thumbnail?storyPath=apps/web/src/Unknown.stories.tsx&appPath=apps/web&exportName=Primary'))
        .status,
    ).toBe(404);

    const url = '/thumbnail?storyPath=apps/web/src/Button.stories.tsx&appPath=apps/web&exportName=Primary';
    const first = await app.request(url);
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('image/webp');
    expect(first.headers.get('x-po-cache')).toBe('miss');
    expect(first.headers.get('x-content-type-options')).toBe('nosniff');
    expect(first.headers.get('cache-control')).toBe('private, max-age=3600');
    const etag = first.headers.get('etag');
    expect(etag).toMatch(/^"[a-f0-9]{64}"$/);

    const second = await app.request(url);
    expect(second.status).toBe(200);
    expect(second.headers.get('x-po-cache')).toBe('hit');
    expect(second.headers.get('etag')).toBe(etag);

    const notModified = await app.request(url, { headers: { 'If-None-Match': etag! } });
    expect(notModified.status).toBe(304);

    const unavailableApp = createPreviewApi(createNodeStoryPreviewService(root));
    expect((await unavailableApp.request(url)).status).toBe(503);
  });

  it('produces deterministic fingerprints independent of fileDigests key order', () => {
    const base = {
      storyPath: 'apps/web/src/Button.stories.tsx',
      appPath: 'apps/web',
      exportName: 'Primary',
      platform: 'web' as const,
      colorScheme: 'light' as const,
      theme: '',
      viewport: { width: 1280, height: 800 },
    };
    const fp1 = buildStoryThumbnailFingerprint({ ...base, fileDigests: { a: '1', b: '2' } });
    const fp2 = buildStoryThumbnailFingerprint({ ...base, fileDigests: { b: '2', a: '1' } });
    expect(fp1).toBe(fp2);
    expect(fp1).toMatch(/^[a-f0-9]{64}$/);
  });
});
