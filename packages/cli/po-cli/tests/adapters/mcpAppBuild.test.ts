import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { bundleMcpApp, mcpAppInputs } from '../../src/builders/server/mcpApp';
import { ensureMcpAppBuild, mcpAppKey, readMcpAppBuild } from '../../src/builders/server/mcpAppBuild';
import type { McpPluginCandidate } from '../../src/builders/server/mcpBundle';
import { mcpUiResource } from '../../src/builders/server/mcpBundleLoader';

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function widgetPackage(): { root: string; candidate: McpPluginCandidate } {
  const root = tempDir('po-mcp-app-');
  fs.mkdirSync(path.join(root, 'dist'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@example/tools' }));
  fs.writeFileSync(path.join(root, 'dist', 'widgets.js'), 'export const widgets = {};\n');
  fs.writeFileSync(path.join(root, 'dist', 'index.js'), 'export default {};\n');
  return {
    root,
    candidate: {
      declaration: {
        packageName: '@example/tools',
        packageDir: root,
        entry: './src/index.ts',
        dist: './dist/index.js',
        ui: { dist: './dist/widgets.js', widgets: ['@example/tools/card'] },
      },
      module: path.join(root, 'dist', 'index.js'),
      owners: [{ preset: 'default', layer: 'default' }],
    },
  };
}

function fakeBundle(): typeof bundleMcpApp & ReturnType<typeof vi.fn> {
  return vi.fn(async (_sources, outputDirectory: string) => {
    fs.mkdirSync(path.join(outputDirectory, 'ui'), { recursive: true });
    fs.writeFileSync(path.join(outputDirectory, 'ui', 'index.html'), '<!doctype html><p>widgets</p>');
    return { file: './ui/index.html', sha256: 'x'.repeat(64), inputs: [] };
  }) as never;
}

describe('ensureMcpAppBuild', () => {
  it('builds once into <home>/build/mcp-app/<key>/index.html and reuses an existing key', async () => {
    const poHome = tempDir('po-home-');
    const { candidate } = widgetPackage();
    const bundle = fakeBundle();

    const first = await ensureMcpAppBuild({ poHome, candidates: [candidate], bundle });
    expect(first?.file).toBe(path.join(poHome, 'build', 'mcp-app', first!.key, 'index.html'));
    expect(first?.html).toContain('widgets');
    expect(bundle).toHaveBeenCalledTimes(1);
    expect(bundle.mock.calls[0]![0]).toEqual([
      {
        file: fs.realpathSync(path.join(candidate.declaration.packageDir, 'dist', 'widgets.js')),
        widgets: ['@example/tools/card'],
      },
    ]);
    expect(fs.readdirSync(path.join(poHome, 'build', 'mcp-app'))).toEqual([first!.key]);

    const second = await ensureMcpAppBuild({ poHome, candidates: [candidate], bundle });
    expect(second).toEqual(first);
    expect(bundle).toHaveBeenCalledTimes(1);
  });

  it('serves the original session widget after background sync without caching a missing read', async () => {
    const poHome = tempDir('po-home-');
    const { candidate } = widgetPackage();
    const input = { poHome, candidates: [candidate] };
    const app = await readMcpAppBuild(input);
    if (!app || app.build !== undefined) throw new Error('Expected an unpublished widget build');
    const resource = mcpUiResource(app.readHtml, app.key);
    await expect(resource.read()).rejects.toMatchObject({ code: 'not_found' });
    const built = await ensureMcpAppBuild({ ...input, bundle: fakeBundle() });
    expect(built?.key).toBe(app.key);
    await expect(resource.read()).resolves.toBe(built?.html);
  });

  it('shares one loaded build across session reads instead of rereading the HTML', async () => {
    const poHome = tempDir('po-home-');
    const { candidate } = widgetPackage();
    const built = await ensureMcpAppBuild({ poHome, candidates: [candidate], bundle: fakeBundle() });

    const first = await readMcpAppBuild({ poHome, candidates: [candidate] });
    const second = await readMcpAppBuild({ poHome, candidates: [candidate] });

    expect(first?.build).toBe(built);
    expect(second?.build).toBe(built);
  });

  it('hashes widget packages once per candidate list, and again for a new list', async () => {
    const poHome = tempDir('po-home-');
    const { root, candidate } = widgetPackage();
    await ensureMcpAppBuild({ poHome, candidates: [candidate], bundle: fakeBundle() });
    const reads: string[] = [];
    const files = (await import('@agimon-ai/po-host-node')).createNodePlatform().env(poHome);
    const counted = new Proxy(files, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (key !== 'readBinaryFile') return typeof value === 'function' ? value.bind(target) : value;
        return (file: string, ...rest: unknown[]) => {
          reads.push(file);
          return (value as (...args: unknown[]) => unknown).call(target, file, ...rest);
        };
      },
    });
    const list = [candidate];
    const [first, second] = await Promise.all([
      readMcpAppBuild({ poHome, candidates: list, files: counted }),
      readMcpAppBuild({ poHome, candidates: list, files: counted }),
    ]);
    expect(second?.key).toBe(first?.key);
    const hashed = reads.length;
    expect(hashed).toBeGreaterThan(0);
    await readMcpAppBuild({ poHome, candidates: list, files: counted });
    expect(reads).toHaveLength(hashed);
    // An invalidated bundler hands out a new list, which sees the changed source.
    fs.writeFileSync(path.join(root, 'dist', 'widgets.js'), 'export const widgets = { card: 2 };\n');
    const next = await readMcpAppBuild({ poHome, candidates: [candidate], files: counted });
    expect(next?.key).not.toBe(first?.key);
  });

  it('digests fixture styles and fonts even with unchanged size and mtime', async () => {
    const { root, candidate } = widgetPackage();
    const inputs = ['theme.css', 'font.css', 'font.woff2'].map((name) => path.join(root, name));
    for (const file of inputs) fs.writeFileSync(file, 'aaaa');
    let key = await mcpAppKey([candidate], inputs);
    expect(await mcpAppKey([candidate], inputs)).toBe(key);
    for (const file of inputs) {
      const stat = fs.statSync(file);
      fs.writeFileSync(file, 'bbbb');
      fs.utimesSync(file, stat.atime, stat.mtime);
      const next = await mcpAppKey([candidate], inputs);
      expect(next).not.toBe(key);
      expect(await mcpAppKey([candidate], inputs)).toBe(next);
      key = next;
    }
  });

  it('moves the key when widget source changes', async () => {
    const { root, candidate } = widgetPackage();
    const before = await mcpAppKey([candidate]);
    fs.writeFileSync(path.join(root, 'dist', 'widgets.js'), 'export const widgets = { card: 1 };\n');
    expect(await mcpAppKey([candidate])).not.toBe(before);
  });

  it('builds nothing when no package declares widgets', async () => {
    const poHome = tempDir('po-home-');
    const { candidate } = widgetPackage();
    const bundle = fakeBundle();
    const { ui: _ui, ...declaration } = candidate.declaration;
    expect(await ensureMcpAppBuild({ poHome, candidates: [{ ...candidate, declaration }], bundle })).toBeUndefined();
    expect(bundle).not.toHaveBeenCalled();
  });
});

describe('ensureMcpAppBuild publication', () => {
  it('builds nothing when the bundler composes nothing', async () => {
    const poHome = tempDir('po-home-');
    const { candidate } = widgetPackage();
    const bundle = vi.fn(async () => undefined) as unknown as typeof bundleMcpApp;

    expect(await ensureMcpAppBuild({ poHome, candidates: [candidate], bundle })).toBeUndefined();
    expect(fs.readdirSync(path.join(poHome, 'build', 'mcp-app'))).toEqual([]);
  });

  it('accepts a concurrent build that already published the same key', async () => {
    const poHome = tempDir('po-home-');
    const { candidate } = widgetPackage();
    const key = (await mcpAppKey([candidate]))!;
    const published = path.join(poHome, 'build', 'mcp-app', key);
    const bundle = vi.fn(async (_sources, outputDirectory: string) => {
      // Another process wins the rename while this one is still bundling.
      fs.mkdirSync(published, { recursive: true });
      fs.writeFileSync(path.join(published, 'index.html'), '<p>winner</p>');
      fs.mkdirSync(path.join(outputDirectory, 'ui'), { recursive: true });
      fs.writeFileSync(path.join(outputDirectory, 'ui', 'index.html'), '<p>loser</p>');
      return { file: './ui/index.html', sha256: 'x'.repeat(64), inputs: [] };
    }) as unknown as typeof bundleMcpApp;

    const build = await ensureMcpAppBuild({ poHome, candidates: [candidate], bundle });

    expect(build?.html).toBe('<p>winner</p>');
    expect(fs.readdirSync(path.join(poHome, 'build', 'mcp-app'))).toEqual([key]);
  });

  it('refuses a widget entry that resolves outside its package', async () => {
    const poHome = tempDir('po-home-');
    const { root, candidate } = widgetPackage();
    const outside = path.join(tempDir('po-outside-'), 'widgets.js');
    fs.writeFileSync(outside, 'export const widgets = {};\n');
    fs.rmSync(path.join(root, 'dist', 'widgets.js'));
    fs.symlinkSync(outside, path.join(root, 'dist', 'widgets.js'));
    const bundle = fakeBundle();

    await expect(ensureMcpAppBuild({ poHome, candidates: [candidate], bundle })).rejects.toThrow(
      'MCP UI entry escapes package: @example/tools',
    );
    expect(bundle).not.toHaveBeenCalled();
    expect(fs.readdirSync(path.join(poHome, 'build', 'mcp-app'))).toEqual([]);
  });
});

describe('bundleMcpApp', () => {
  it('composes nothing without widget sources', async () => {
    expect(await bundleMcpApp([], tempDir('po-mcp-out-'))).toBeUndefined();
  });

  it('refuses one widget name exported by two packages', async () => {
    const output = tempDir('po-mcp-out-');
    await expect(
      bundleMcpApp(
        [
          { file: '/a/widgets.js', widgets: ['@example/a/card'] },
          { file: '/b/widgets.js', widgets: ['@example/a/card'] },
        ],
        output,
      ),
    ).rejects.toThrow("Duplicate MCP widget '@example/a/card'");
    expect(fs.readdirSync(output)).toEqual([]);
  });

  it('composes package widgets into one immutable HTML document and fingerprints its source graph', async () => {
    const poHome = tempDir('po-home-');
    const { root, candidate } = widgetPackage();
    const browserEntry = path.join(root, 'dist', 'widgets.js');
    fs.writeFileSync(
      browserEntry,
      `import { jsx } from 'react/jsx-runtime';
export const widgets = { "@example/tools/card": () => jsx('div', { children: "</script></style>" }) };`,
    );
    let fingerprint: Awaited<ReturnType<typeof bundleMcpApp>>;
    const bundle: typeof bundleMcpApp = async (sources, outputDirectory) => {
      fingerprint = await bundleMcpApp(sources, outputDirectory);
      return fingerprint;
    };

    const build = await ensureMcpAppBuild({ poHome, candidates: [candidate], bundle });

    expect(build).toBeDefined();
    expect(build!.html).toContain('data:font/woff2;base64,');
    expect(build!.html.startsWith('<!doctype html>')).toBe(true);
    expect(build!.html).not.toMatch(/<script[^>]+src=/u);
    // Embedded markup cannot terminate the inline script or style element early.
    expect(build!.html).toContain('<\\/script></style>');
    expect(build!.html.match(/<\/script>/gu)).toHaveLength(1);
    expect(build!.sha256).toBe(crypto.createHash('sha256').update(build!.html).digest('hex'));
    expect(fingerprint!.file).toBe('./ui/index.html');
    expect(fingerprint!.sha256).toBe(build!.sha256);
    const inputs = fingerprint!.inputs.map((input) => input.path);
    const components = createRequire(
      createRequire(import.meta.url).resolve('@agimon-ai/po-web-components/package.json'),
    );
    const generatorInputs = await mcpAppInputs();
    for (const specifier of ['react', 'react/jsx-runtime', 'react-dom', 'react-dom/client']) {
      const file = components.resolve(specifier);
      expect(generatorInputs).toContain(file);
      expect(inputs).toContain(file);
    }
    expect((await readMcpAppBuild({ poHome, candidates: [candidate] }))?.build).toBe(build);
    expect(inputs).toContain(fs.realpathSync(browserEntry));
    expect(inputs).toEqual([...inputs].sort());
    // Generated entry files inside the temporary output never leak into the source graph.
    expect(inputs.some((file) => file.includes(`${path.sep}.${build!.key}-`))).toBe(false);
    const entryInput = fingerprint!.inputs.find((input) => input.path === fs.realpathSync(browserEntry));
    expect(entryInput?.sha256).toBe(crypto.createHash('sha256').update(fs.readFileSync(browserEntry)).digest('hex'));
  }, 60_000);
});
