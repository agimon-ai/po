import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { nodeSpecBundlerFs, nodeTestInfoFs } from '../../src/container/index.js';
import { processCapacity } from '../../src/services/BrowserProcessAdmission.js';
import {
  type BundleResult,
  type BundleWithHooksOptions,
  type ISpecBundlerService,
  SpecBundlerService,
} from '../../src/services/SpecBundlerService.js';
import { SpecRunner } from '../../src/services/SpecRunner.js';

function createTrackingBundler(inner: ISpecBundlerService): {
  bundler: ISpecBundlerService;
  outputPaths: string[];
} {
  const outputPaths: string[] = [];
  const track = (result: BundleResult): BundleResult => {
    outputPaths.push(result.outputPath);
    return result;
  };
  return {
    outputPaths,
    bundler: {
      bundle: async (specPath: string) => track(await inner.bundle(specPath)),
      bundleWithHooks: async (options: BundleWithHooksOptions) => track(await inner.bundleWithHooks(options)),
    },
  };
}

async function fileExists(targetPath: string): Promise<boolean> {
  return access(targetPath).then(
    () => true,
    () => false,
  );
}

describe('Real esbuild + Chromium SpecBundlerService and SpecRunner integration', () => {
  let scratchDir: string;
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    scratchDir = await mkdtemp(join(tmpdir(), 'browse-spec-it-'));
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const match = /^\/spec\/([a-zA-Z0-9_-]+)$/.exec(url.pathname);
      if (!match) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      const id = match[1];
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        `<!doctype html><html><head><title>Spec ${id}</title></head><body><main id="marker">${id}</main></body></html>`,
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(scratchDir, { recursive: true, force: true });
  });

  it('bundles concurrent same-basename specs with real esbuild into distinct UUID artifacts and cleans them up', async () => {
    const count = 16;
    const specPaths = await Promise.all(
      Array.from({ length: count }, async (_, index) => {
        const dir = join(scratchDir, `bundle-${index}`);
        await mkdir(dir, { recursive: true });
        const specPath = join(dir, 'shared.spec.ts');
        const id = `bundle-id-${index}`;
        await writeFile(
          specPath,
          [
            "import { test, expect } from '@playwright/test';",
            `export const SPEC_MARKER = '${id}';`,
            `test('${id}', async ({ page }) => {`,
            `  await page.goto('${baseUrl}/spec/${id}');`,
            `  await expect(page.locator('#marker')).toHaveText('${id}');`,
            '});',
          ].join('\n'),
          'utf8',
        );
        return { specPath, id };
      }),
    );

    const bundler = new SpecBundlerService(path, nodeSpecBundlerFs());
    const results = await Promise.all(specPaths.map(({ specPath }) => bundler.bundle(specPath)));

    try {
      const uniquePaths = new Set(results.map((r) => r.outputPath));
      expect(uniquePaths.size).toBe(count);

      for (let i = 0; i < count; i++) {
        const { outputPath } = results[i]!;
        const { id } = specPaths[i]!;
        expect(outputPath).toMatch(/shared\.spec-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.js$/);
        const contents = await readFile(outputPath, 'utf8');
        expect(contents).toContain(id);
      }
    } finally {
      await Promise.all(results.map((r) => r.cleanup()));
    }

    const remaining = await Promise.all(results.map((r) => fileExists(r.outputPath)));
    expect(remaining).toEqual(Array(count).fill(false));
  }, 30_000);

  it('loads concurrent same-basename specs without collector cross-contamination and runs hooks with env restoration', async () => {
    const specCount = 6;
    const specEntries = await Promise.all(
      Array.from({ length: specCount }, async (_, index) => {
        const dir = join(scratchDir, `load-${index}`);
        await mkdir(dir, { recursive: true });
        const specPath = join(dir, 'shared.spec.ts');
        const id = `load-spec-${index}`;
        await writeFile(
          specPath,
          [
            "import { test, expect } from '@playwright/test';",
            `const capturedHooksDir = process.env.__HOOKS_SOURCE_DIR__ ?? 'unset';`,
            `test('${id}:' + capturedHooksDir, async ({ page }) => {`,
            `  await page.goto('${baseUrl}/spec/${id}');`,
            `  await expect(page.locator('#marker')).toHaveText('${id}');`,
            '});',
          ].join('\n'),
          'utf8',
        );
        return { specPath, id, dir };
      }),
    );

    const hooksDir = join(scratchDir, 'hooks');
    await mkdir(hooksDir, { recursive: true });
    const hooksPath = join(hooksDir, 'setup-hooks.ts');
    await writeFile(
      hooksPath,
      [
        'export async function setup() {',
        '  await Promise.resolve();',
        '  if (!process.env.__HOOKS_SOURCE_DIR__) {',
        "    throw new Error('Expected __HOOKS_SOURCE_DIR__ during hooks setup');",
        '  }',
        '}',
      ].join('\n'),
      'utf8',
    );

    const { bundler, outputPaths } = createTrackingBundler(new SpecBundlerService(path, nodeSpecBundlerFs()));
    const runner = new SpecRunner(bundler, undefined, path, nodeTestInfoFs());

    const hadPrior = Object.hasOwn(process.env, '__HOOKS_SOURCE_DIR__');
    const priorValue = process.env.__HOOKS_SOURCE_DIR__;
    process.env.__HOOKS_SOURCE_DIR__ = '/sentinel/original-dir';

    try {
      const suites = await Promise.all(
        specEntries.map(({ specPath }, index) => runner.loadSpec(specPath, index % 2 === 0 ? hooksPath : undefined)),
      );

      for (let i = 0; i < specCount; i++) {
        const suite = suites[i]!;
        const { specPath, id } = specEntries[i]!;
        expect(suite.specPath).toBe(specPath);
        expect(suite.allTests).toHaveLength(1);
        expect(suite.allTests[0]!.title).toBe(`${id}:/sentinel/original-dir`);
      }

      // Outer env value must be restored after hooks run.
      expect(process.env.__HOOKS_SOURCE_DIR__).toBe('/sentinel/original-dir');
      // All real bundle files created during loadSpec must have been cleaned up.
      expect(outputPaths).toHaveLength(specCount);
      const stillPresent = await Promise.all(outputPaths.map((p) => fileExists(p)));
      expect(stillPresent).toEqual(Array(specCount).fill(false));
    } finally {
      if (hadPrior) {
        process.env.__HOOKS_SOURCE_DIR__ = priorValue;
      } else {
        delete process.env.__HOOKS_SOURCE_DIR__;
      }
    }
  }, 30_000);

  it('executes concurrent same-basename specs in real Chromium with bounded BrowserCapacity and zero cross-contamination', async () => {
    const specCount = 4;
    const specEntries = await Promise.all(
      Array.from({ length: specCount }, async (_, index) => {
        const dir = join(scratchDir, `exec-${index}`);
        await mkdir(dir, { recursive: true });
        const specPath = join(dir, 'shared.spec.ts');
        const id = `chromium-spec-${index}`;
        await writeFile(
          specPath,
          [
            "import { test, expect } from '@playwright/test';",
            `test('${id}', async ({ page }) => {`,
            `  await page.goto('${baseUrl}/spec/${id}');`,
            `  await expect(page).toHaveTitle('Spec ${id}');`,
            `  await expect(page.locator('#marker')).toHaveText('${id}');`,
            '});',
          ].join('\n'),
          'utf8',
        );
        return { specPath, id };
      }),
    );

    const capacity = processCapacity({ browserCapacity: { maxProcesses: 2, maxPending: 4 } });
    const { bundler, outputPaths } = createTrackingBundler(new SpecBundlerService(path, nodeSpecBundlerFs()));
    const runner = new SpecRunner(bundler, capacity, path, nodeTestInfoFs());

    const results = await Promise.all(
      specEntries.map(({ specPath }, index) =>
        runner.executeSpec({
          specPath,
          sessionId: `it-session-${index}`,
          browserType: 'chromium',
          headless: true,
        }),
      ),
    );

    for (let i = 0; i < specCount; i++) {
      const result = results[i]!;
      const { specPath, id } = specEntries[i]!;
      expect(result.specPath).toBe(specPath);
      expect(result.success).toBe(true);
      expect(result.totalTests).toBe(1);
      expect(result.passed).toBe(1);
      expect(result.failed).toBe(0);
      expect(result.testResults[0]?.title).toBe(id);
      expect(result.testResults[0]?.passed).toBe(true);
    }

    expect(outputPaths).toHaveLength(specCount);
    const stillPresent = await Promise.all(outputPaths.map((p) => fileExists(p)));
    expect(stillPresent).toEqual(Array(specCount).fill(false));
  }, 60_000);
});
