import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { PO_SESSION_TEMP_DIR } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { ChildBundlerService } from '@agimon-ai/po-style-system-tooling';
import { vi } from 'vitest';

import { createStyleSystemApi } from '../../src/services/previewApi';
import type { StoryPreviewBuildResult, StoryPreviewImageResult } from '../../src/services/storyPreview';
import { routes } from '../../src/types/apiRoutes';
import type { Measure, Work } from './styleSystem.bench';

interface BrowserType {
  launch(...args: unknown[]): Promise<{ close(...args: unknown[]): Promise<void> }>;
}

export async function previewBenchmarks(root: string, measure: Measure): Promise<void> {
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"po-style-bench","private":true,"type":"module"}');
  fs.writeFileSync(path.join(root, 'style-system.config.yaml'), 'root: true\ndefaults:\n  type: tailwind\n');
  const requireTooling = createRequire(import.meta.resolve('@agimon-ai/po-style-system-tooling'));
  const modules = path.join(root, 'node_modules');
  fs.mkdirSync(modules);
  for (const name of ['react', 'react-dom', 'tailwindcss']) {
    fs.symlinkSync(path.dirname(requireTooling.resolve(`${name}/package.json`)), path.join(modules, name), 'dir');
  }
  const sources = new Map<string, string>();
  for (const app of ['app-a', 'app-b']) {
    const directory = path.join(root, app);
    fs.mkdirSync(directory);
    fs.writeFileSync(
      path.join(directory, 'style-system.config.yaml'),
      'type: tailwind\nviewport:\n  width: 320\n  height: 200\n',
    );
    const source = `import React from 'react';\nexport default { title: '${app}/Button' };\nexport const Primary = { render: () => <button>Benchmark ${app}</button> };`;
    fs.writeFileSync(path.join(directory, 'Button.stories.tsx'), source);
    sources.set(app, createHash('sha256').update(source).digest('hex'));
  }
  const output = path.join(root, 'session-temp');
  fs.mkdirSync(output);
  const files = createNodePlatform().env(root);
  let work: Work | undefined;
  const count = (key: string, value = 1) => {
    if (work) work[key] = (work[key] ?? 0) + value;
  };
  async function timed<T>(key: string, fn: () => Promise<T>): Promise<T> {
    count(`${key}Calls`);
    const start = performance.now();
    try {
      return await fn();
    } finally {
      count(`${key}Ms`, performance.now() - start);
    }
  }

  const openBinary = files.openBinaryReader.bind(files);
  files.openBinaryReader = async (...args) => {
    if (!args[0].endsWith('.stories.tsx')) return openBinary(...args);
    const result = await timed('hostStoryOpen', () => openBinary(...args));
    if (result.ok) {
      const read = result.value.read.bind(result.value);
      result.value.read = (...readArgs) => timed('hostStoryRead', () => read(...readArgs));
    }
    return result;
  };
  const readFile = fs.promises.readFile.bind(fs.promises);
  vi.spyOn(fs.promises, 'readFile').mockImplementation((...args) => {
    if (typeof args[0] === 'string' && args[0].startsWith(`${root}${path.sep}`)) {
      if (args[0].endsWith('style-system.config.yaml')) return timed('configRead', () => readFile(...args));
      if (args[0].endsWith('.stories.tsx')) return timed('nodeStoryRead', () => readFile(...args));
    }
    return readFile(...args);
  });
  const prerender = ChildBundlerService.prototype.prerenderComponent;
  vi.spyOn(ChildBundlerService.prototype, 'prerenderComponent').mockImplementation(function (
    this: ChildBundlerService,
    ...args
  ) {
    return timed('bundlerPrerender', () => prerender.apply(this, args));
  });
  const cleanup = ChildBundlerService.prototype.cleanup;
  vi.spyOn(ChildBundlerService.prototype, 'cleanup').mockImplementation(function (this: ChildBundlerService) {
    return timed('bundlerCleanup', () => cleanup.call(this));
  });
  const rm = fs.promises.rm.bind(fs.promises);
  vi.spyOn(fs.promises, 'rm').mockImplementation((...args) =>
    typeof args[0] === 'string' && args[0].startsWith(`${root}${path.sep}`)
      ? timed('nodeArtifactRemove', () => rm(...args))
      : rm(...args),
  );
  // Instrument the actual Playwright instance resolved by tooling, not a second installation or fake renderer.
  const { chromium, firefox } = requireTooling('playwright') as {
    chromium: BrowserType;
    firefox: BrowserType;
  };
  for (const [name, browserType] of [
    ['chromium', chromium],
    ['firefox', firefox],
  ] as const) {
    const launch = browserType.launch.bind(browserType);
    vi.spyOn(browserType, 'launch').mockImplementation(async (...args) => {
      const browser = await timed(`${name}LaunchAttempt`, () => launch(...args));
      count(`${name}Launches`);
      const close = browser.close.bind(browser);
      browser.close = (...closeArgs) => timed('browserClose', () => close(...closeArgs));
      return browser;
    });
  }

  const environment = { ...process.env, [PO_SESSION_TEMP_DIR]: output };
  const start = () =>
    createStyleSystemApi(() => files).start({
      scope: 'session',
      sessionId: 'bench',
      workspaceRoot: root,
      environment,
      onNotice: () => {},
    });
  type Mount = ReturnType<typeof start>;
  async function call(
    mount: Mount,
    route: string,
    body: unknown,
    method: 'POST' | 'DELETE' = 'POST',
  ): Promise<Response> {
    const response = await mount.fetch(
      new Request(`http://po.test${route}`, { method, body: JSON.stringify(body) }) as Parameters<Mount['fetch']>[0],
    );
    if (!response.ok) throw new Error(`${route}: HTTP ${response.status}: ${await response.text()}`);
    return response;
  }
  for (const route of ['build', 'image'] as const) {
    for (const mode of ['cold', 'same-story', 'alternating-app'] as const) {
      const reused = mode === 'cold' ? undefined : start();
      const render = async (mount: Mount, appPath: string) => {
        const storyPath = `${appPath}/Button.stories.tsx`;
        const response = await call(mount, routes[route].path, { appPath, storyPath, storyExport: 'Primary' });
        if (route === 'build') {
          const result = (await response.json()) as StoryPreviewBuildResult;
          assert.equal(result.sourceSha256, sources.get(appPath));
          assert.equal(result.storyPath, storyPath);
          assert.match(result.html, /<html[ >]/u);
          const disposed = await timed('httpDispose', async () =>
            (await call(mount, routes.dispose.path, { handle: result.handle }, routes.dispose.method)).json(),
          );
          assert.deepEqual(disposed, { disposed: true });
        } else {
          const result = (await response.json()) as StoryPreviewImageResult;
          assert.equal(result.sourceSha256, sources.get(appPath));
          assert.equal(result.storyPath, storyPath);
          assert.equal(result.mimeType, 'image/png');
          assert.equal(result.width, 320);
          assert.equal(result.height, 200);
          assert(Buffer.from(result.data, 'base64').subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')));
        }
      };
      try {
        if (reused) await render(reused, mode === 'alternating-app' ? 'app-b' : 'app-a');
        await measure(
          `preview/${route}/${mode}`,
          async (counters, sample) => {
            Object.assign(counters, { configReadCalls: 0, nodeStoryReadCalls: 0, hostStoryOpenCalls: 0 });
            work = counters;
            const mount = reused ?? start();
            try {
              await render(mount, mode === 'alternating-app' && sample % 2 === 1 ? 'app-b' : 'app-a');
            } finally {
              if (!reused) await timed('mountClose', () => Promise.resolve(mount.close()));
              work = undefined;
            }
          },
          // System Chrome shutdown can take seconds; keep this diagnostic workload bounded.
          route === 'image' ? 3 : 12,
        );
      } finally {
        await Promise.resolve(reused?.close());
      }
    }
  }
}
