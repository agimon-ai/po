import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCatalogDiscoveryCache, StyleSystemCatalogService } from '../../src/services/styleSystemCatalog';
import { createStyleIndexes } from '../../src/services/workspaceEngine';
import { nodeStyleSystemHost } from '../helpers/nodeHost';

let root: string;
function write(file: string, content: string): void {
  const target = path.join(root, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}
function story(title: string, tags = ['style-system']): string {
  return `const meta = { title: '${title}', tags: ${JSON.stringify(tags)} };\nexport default meta;\nexport const Playground = {};\nexport const Small = { name: 'Small button' };`;
}
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-style-catalog-'));
  fs.mkdirSync(path.join(root, '.git'));
  write(
    'style-system.config.yaml',
    'root: true\nsharedComponentTags: [shared]\ndefaults:\n  type: tailwind\npresets:\n  web:\n    colorScheme: dark\n',
  );
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('style-system catalog', () => {
  it('bounds mounted probes, shares cold reads and performs no warm scans until refresh', async () => {
    for (let i = 0; i < 10; i++) write(i + '.stories.tsx', story('Story' + i));
    let active = 0;
    let peak = 0;
    const realpath = vi.fn(async (file: string) => {
      peak = Math.max(peak, ++active);
      try {
        return await fs.promises.realpath(file);
      } finally {
        active--;
      }
    });
    const service = new StyleSystemCatalogService(
      root,
      { ...fs.promises, realpath },
      {
        runExit: (program, options) => Effect.runPromiseExit(program, { signal: options?.signal }),
      },
      { host: nodeStyleSystemHost },
    );
    const cold = service.read();
    expect(service.read()).toBe(cold);
    expect((await cold).components).toHaveLength(10);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
    realpath.mockClear();
    write('0.stories.tsx', story('Changed'));
    expect(service.read()).toBe(cold);
    expect(realpath).not.toHaveBeenCalled();
    const refreshed = await service.read({ refresh: true });
    expect(refreshed.components[0].title).toBe('Changed');
    expect(realpath).toHaveBeenCalled();
    expect(await service.read()).toBe(refreshed);
  });

  it('evicts an interrupted mounted scan so the next read retries', async () => {
    const controller = new AbortController();
    const service = new StyleSystemCatalogService(
      root,
      fs.promises,
      {
        runExit: (program, options) => {
          if (options?.signal) expect(options.signal).toBe(controller.signal);
          controller.abort(new Error('cancel catalog'));
          return Effect.runPromiseExit(program, { signal: options?.signal });
        },
      },
      { host: nodeStyleSystemHost },
    );
    await expect(service.read({}, controller.signal)).rejects.toThrow('cancel catalog');
    expect((await service.read()).workspace).toBeDefined();
  });

  it('discovers independent configs, preserves duplicate titles and config-less shared stories', async () => {
    write('apps/a/style-system.config.yaml', 'extends: web\n');
    write('apps/b/style-system.config.yaml', 'extends: web\n');
    write('apps/a/Button.stories.tsx', story('Button', ['shared']));
    write('apps/b/Button.stories.tsx', story('Button'));
    write('packages/ui/Button.stories.tsx', story('Button', ['shared']));
    write('templates/sample/style-system.config.yaml', 'extends: web\n');
    write('node_modules/vendor/Button.stories.tsx', story('Ignored'));
    write('dist/Button.stories.tsx', story('Ignored'));
    write('tmp/cloud-check/apps/a/style-system.config.yaml', 'extends: web\n');
    write('tmp/cloud-check/apps/a/Button.stories.tsx', story('Button', ['shared']));
    const catalog = await new StyleSystemCatalogService(root, fs.promises, undefined, {
      host: nodeStyleSystemHost,
    }).read();
    expect(catalog.projects.map((project) => project.appPath)).toEqual(['apps/a', 'apps/b']);
    expect(catalog.projects[0].provenance.presets).toEqual(['web']);
    expect(catalog.projects[0].settings.colorScheme).toBe('dark');
    expect(catalog.workspace?.configPath).toBe('style-system.config.yaml');
    expect(catalog.components).toHaveLength(3);
    expect(catalog.components.find((component) => component.storyPath.startsWith('packages/'))).toMatchObject({
      shared: true,
      projectPath: undefined,
    });
    expect(catalog.components.find((component) => component.storyPath.startsWith('apps/a/'))).toMatchObject({
      projectPath: 'apps/a',
      shared: true,
    });
    expect(catalog.components[0].exports.map((variant) => variant.exportName)).toEqual(['Playground', 'Small']);
  });

  it('still discovers configs and stories after a large unrelated asset listing', async () => {
    write('packages/ui/style-system.config.yaml', 'extends: web\n');
    write('packages/ui/Button.stories.tsx', story('Button', ['shared']));
    const entries = fs.readdirSync(root, { withFileTypes: true });
    const asset = { isDirectory: () => false, isSymbolicLink: () => false, isFile: () => true };
    const crowded = [
      ...Array.from({ length: 20001 }, (_, index) => ({ ...asset, name: `000-asset-${index}.png` })),
      ...entries,
    ];
    const listing = vi
      .spyOn(fs.promises, 'readdir')
      .mockResolvedValueOnce(crowded as unknown as Awaited<ReturnType<typeof fs.promises.readdir>>);
    try {
      const catalog = await new StyleSystemCatalogService(root, fs.promises, undefined, {
        host: nodeStyleSystemHost,
      }).read();
      expect(catalog.projects.map((project) => project.appPath)).toEqual(['packages/ui']);
      expect(catalog.workspace?.configPath).toBe('style-system.config.yaml');
      expect(catalog.components).toHaveLength(1);
      expect(catalog.truncated).toBe(false);
    } finally {
      listing.mockRestore();
    }
  });

  it('returns partial diagnostics, skips escaping symlinks, and refreshes cached metadata', async () => {
    write('apps/bad/style-system.config.yaml', 'extends: missing\n');
    write('apps/bad/Bad.stories.tsx', 'export const = ;');
    write('packages/ui/Good.stories.tsx', story('Good'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'po-style-outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'Outside.stories.tsx'), story('Outside'));
      fs.symlinkSync(outside, path.join(root, 'outside'));
      const service = new StyleSystemCatalogService(root, fs.promises, undefined, { host: nodeStyleSystemHost });
      const catalog = await service.read();
      expect(catalog.components.map((component) => component.title)).toEqual(['Good']);
      expect(catalog.projects[0].error).toContain('missing');
      expect(catalog.diagnostics).toHaveLength(2);
      write('packages/ui/New.stories.tsx', story('New'));
      expect((await service.read()).components).toHaveLength(1);
      expect((await service.read({ refresh: true })).components).toHaveLength(2);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('deduplicates equivalent root/scope discovery, isolates different scopes, cancels callers independently, and tracks refresh generations', async () => {
    write('packages/ui/Button.stories.tsx', story('Button'));
    const cache = createCatalogDiscoveryCache();
    let releaseFirst!: () => void;
    let firstScanCount = 0;
    const realpath = vi.fn(async (file: string) => {
      if (firstScanCount === 0 && file === root) {
        firstScanCount += 1;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return fs.promises.realpath(file);
    });
    const sharedA = new StyleSystemCatalogService(root, { ...fs.promises, realpath }, undefined, {
      cache,
      scopeKey: 'env-1',
      host: nodeStyleSystemHost,
    });
    const sharedB = new StyleSystemCatalogService(root, fs.promises, undefined, {
      cache,
      scopeKey: 'env-1',
      host: nodeStyleSystemHost,
    });
    const otherScope = new StyleSystemCatalogService(root, fs.promises, undefined, {
      cache,
      scopeKey: 'env-2',
      host: nodeStyleSystemHost,
    });

    const controllerA = new AbortController();
    const readA = sharedA.read({}, controllerA.signal);
    const readB = sharedB.read();
    controllerA.abort(new Error('caller A cancelled'));
    await expect(readA).rejects.toThrow('caller A cancelled');
    releaseFirst();
    const viewB = await readB;
    expect(viewB.components).toHaveLength(1);
    expect(await sharedB.read()).toBe(viewB);

    // Different scope does not reuse env-1 entry.
    const viewOther = await otherScope.read();
    expect(viewOther).not.toBe(viewB);
    expect(viewOther.components).toHaveLength(1);

    // Refresh starts a new generation; stale failure cannot evict the newer generation.
    let rejectStale!: (reason: unknown) => void;
    const stale = cache.read(
      'gen-key',
      () =>
        new Promise((_, reject) => {
          rejectStale = reject;
        }),
      { refresh: true },
    );
    const freshView = { projects: [], components: [], diagnostics: [], truncated: true };
    const fresh = await cache.read('gen-key', async () => freshView, { refresh: true });
    expect(fresh).toBe(freshView);
    rejectStale(new Error('stale failed'));
    await expect(stale).rejects.toThrow('stale failed');
    expect(
      await cache.read('gen-key', async () => {
        throw new Error('should stay cached');
      }),
    ).toBe(freshView);
  });
});

it('shares only derived indexes, never granted discovery or failures across sessions', async () => {
  const indexes = createStyleIndexes();
  const options = () => ({
    indexes,
    cache: createCatalogDiscoveryCache(),
    scopeKey: 'same',
    host: nodeStyleSystemHost,
  });
  write('Button.stories.tsx', story('Button'));
  const allowed = new StyleSystemCatalogService(root, fs.promises, undefined, options());
  const denied = new StyleSystemCatalogService(
    root,
    {
      ...fs.promises,
      realpath: async () => {
        throw new Error('denied');
      },
    },
    undefined,
    options(),
  );
  expect((await allowed.read()).components[0]?.title).toBe('Button');
  await expect(denied.read()).rejects.toThrow('denied');
  write('Apple.stories.tsx', story('Apple'));
  expect((await allowed.read({ refresh: true })).components.map((row) => row.title)).toEqual(['Apple', 'Button']);
});

it('invalidates immutable story and token indexes on changed bytes', () => {
  const indexes = createStyleIndexes();
  const tokens = indexes.tokens('--po-first: 1');
  expect(Object.isFrozen(tokens)).toBe(true);
  expect(indexes.tokens('--po-first: 1')).toBe(tokens);
  expect(indexes.tokens('--po-second: 2')).toEqual(['--po-second']);
  const entries = indexes.storyExports('export const First = {};');
  expect(entries[0]?.exportName).toBe('First');
  expect(Object.isFrozen(entries[0])).toBe(true);
  expect(indexes.storyExports('export const Next = {};')[0]?.exportName).toBe('Next');
  expect(createStyleIndexes().storyExports('export const First = {};')).not.toBe(entries);
});
