/**
 * ComponentRendererService Tests
 *
 * TESTING PATTERNS:
 * - Unit tests with mocked dependencies
 * - Test each method independently
 * - Cover success cases, edge cases, and error handling
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Arrange-Act-Assert pattern
 * - Mock external dependencies
 * - Test behavior, not implementation
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createNodeStyleSystemHost } from '../../src/bin/nodeHost';
import { ComponentRendererService } from '../../src/services/ComponentRendererService';
import type { BaseBundlerService } from '../../src/services/BundlerService';
import type { DesignSystemConfig } from '../../src/config';
import { takeScreenshot } from '../../src/utils/screenshot';
import { withRenderSlot } from '../../src/utils/renderSlots';

vi.mock('../../src/utils/screenshot', () => ({ takeScreenshot: vi.fn() }));

const TEST_APP_PATH = '/test/path';
const CUSTOM_CLEANUP_AGE_MS = 1000;
const OLDER_FILE_OFFSET_MS = 10_000;
const STYLE_SYSTEM_TMP_DIR = 'style-system';
const RETAIN_ONE_FILE = 1;

describe('ComponentRendererService', () => {
  const mockConfig: DesignSystemConfig = {
    type: 'shadcn',
    themeProvider: './src/components/theme-provider',
    cssFiles: ['./src/styles/globals.css'],
    rootComponent: undefined,
  };

  describe('constructor', () => {
    it('should throw error when appPath is undefined', () => {
      expect(() => {
        new ComponentRendererService(mockConfig, undefined as unknown as string);
      }).toThrow();
    });

    it('should create instance with valid config and appPath', () => {
      const service = new ComponentRendererService(mockConfig, '/test/app/path', { host: createNodeStyleSystemHost() });

      expect(service).toBeDefined();
      expect(service).toBeInstanceOf(ComponentRendererService);
    });
  });

  describe('cleanup', () => {
    it('should handle cleanup when tmp directory does not exist', async () => {
      const service = new ComponentRendererService(mockConfig, '/nonexistent/path', {
        host: createNodeStyleSystemHost(),
      });

      await expect(service.cleanup()).resolves.not.toThrow();
    });

    it('should accept custom olderThanMs parameter', async () => {
      const service = new ComponentRendererService(mockConfig, TEST_APP_PATH, { host: createNodeStyleSystemHost() });

      await expect(service.cleanup(CUSTOM_CLEANUP_AGE_MS)).resolves.not.toThrow();
    });

    it('keeps the newest screenshot when enforcing retained file count', async () => {
      const service = new ComponentRendererService(mockConfig, TEST_APP_PATH, { host: createNodeStyleSystemHost() });
      const tmpDir = path.join(os.tmpdir(), STYLE_SYSTEM_TMP_DIR);
      await fs.mkdir(tmpDir, { recursive: true });

      const olderImagePath = path.join(tmpDir, `component-test-old-${Date.now()}.png`);
      const newerImagePath = path.join(tmpDir, `component-test-new-${Date.now()}.png`);
      await fs.writeFile(olderImagePath, 'old');
      await fs.writeFile(newerImagePath, 'new');
      const oldDate = new Date(Date.now() - OLDER_FILE_OFFSET_MS);
      const newDate = new Date();
      await fs.utimes(olderImagePath, oldDate, oldDate);
      await fs.utimes(newerImagePath, newDate, newDate);

      await service.cleanup(undefined, RETAIN_ONE_FILE);

      await expect(fs.access(newerImagePath)).resolves.toBeUndefined();
      await expect(fs.access(olderImagePath)).rejects.toThrow();
      await fs.rm(newerImagePath, { force: true });
    });
  });

  describe('session output', () => {
    it('retains session screenshots on dispose and leaves standalone cleanup unchanged', async () => {
      const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'renderer-output-')));
      try {
        const service = new ComponentRendererService(mockConfig, TEST_APP_PATH, {
          temporaryDirectory: directory,
          host: createNodeStyleSystemHost(),
        });
        const cleanup = vi.spyOn(service, 'cleanup');
        await fs.writeFile(path.join(directory, 'component-retained.png'), 'retained');
        await service.dispose();
        expect(cleanup).not.toHaveBeenCalled();
        expect(await fs.readFile(path.join(directory, 'component-retained.png'), 'utf8')).toBe('retained');
      } finally {
        await fs.rm(directory, { recursive: true, force: true });
      }
    });

    it('rejects a relative output directory', () => {
      expect(
        () =>
          new ComponentRendererService(mockConfig, TEST_APP_PATH, {
            temporaryDirectory: 'relative',
            host: createNodeStyleSystemHost(),
          }),
      ).toThrow('absolute');
    });
  });

  describe('static build output', () => {
    it.each([
      { label: 'removes the single-use build after a render', folder: 'out-1', fails: false, kept: false },
      { label: 'removes the single-use build when the screenshot fails', folder: 'out-2', fails: true, kept: false },
      {
        label: 'keeps a custom bundler folder outside the build layout',
        folder: 'dist-custom',
        fails: false,
        kept: true,
      },
    ])('$label', async ({ folder, fails, kept }) => {
      const appPath = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'renderer-build-')));
      const outputDir =
        folder === 'dist-custom'
          ? path.join(appPath, folder)
          : path.join(appPath, '.tmp', STYLE_SYSTEM_TMP_DIR, folder);
      const htmlFilePath = path.join(outputDir, 'index.html');
      await fs.mkdir(outputDir, { recursive: true });
      await fs.writeFile(htmlFilePath, '<html></html>');
      const bundler = {
        isServerRunning: () => false,
        prerenderComponent: async () => ({ htmlFilePath }),
      } as unknown as BaseBundlerService;
      vi.mocked(takeScreenshot).mockImplementationOnce(async () => {
        if (fails) throw new Error('browser closed');
        return { width: 1, height: 1 } as Awaited<ReturnType<typeof takeScreenshot>>;
      });
      const service = new ComponentRendererService(mockConfig, appPath, {
        bundlerFactory: () => bundler,
        host: createNodeStyleSystemHost(),
      });
      const render = service.renderComponent({
        title: 'Button',
        filePath: 'Button.stories.tsx',
        stories: ['Default'],
      } as never);

      try {
        if (fails) await expect(render).rejects.toThrow('browser closed');
        else await expect(render).resolves.toMatchObject({ html: '<html></html>' });
        expect(
          await fs.stat(outputDir).then(
            () => true,
            () => false,
          ),
        ).toBe(kept);
      } finally {
        await fs.rm(appPath, { recursive: true, force: true });
      }
    });
  });

  describe('render slot priority and abort signal', () => {
    it('forwards priority and signal to withRenderSlot without taking nested slots', async () => {
      const appPath = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'renderer-slot-')));
      let seq = 0;
      let renderCalls = 0;
      const bundler = {
        isServerRunning: () => false,
        prerenderComponent: async () => {
          const outputDir = path.join(appPath, '.tmp', STYLE_SYSTEM_TMP_DIR, `out-slot-${++seq}`);
          const htmlFilePath = path.join(outputDir, 'index.html');
          await fs.mkdir(outputDir, { recursive: true });
          await fs.writeFile(htmlFilePath, '<html></html>');
          return { htmlFilePath };
        },
      } as unknown as BaseBundlerService;
      vi.mocked(takeScreenshot).mockImplementation(async () => {
        renderCalls++;
        return { width: 1, height: 1 } as Awaited<ReturnType<typeof takeScreenshot>>;
      });
      const service = new ComponentRendererService(mockConfig, appPath, {
        bundlerFactory: () => bundler,
        host: createNodeStyleSystemHost(),
      });
      const component = {
        title: 'Button',
        filePath: 'Button.stories.tsx',
        stories: ['Default'],
      } as never;

      let releaseFirst!: () => void;
      let releaseSecond!: () => void;
      const order: string[] = [];
      const first = withRenderSlot(
        () =>
          new Promise<void>((resolve) => {
            releaseFirst = resolve;
          }),
      );
      const second = withRenderSlot(
        () =>
          new Promise<void>((resolve) => {
            releaseSecond = resolve;
          }),
      );

      const controller = new AbortController();
      const abortedLow = service.renderComponent(component, { priority: 'low', signal: controller.signal });
      const queuedLow = service.renderComponent(component, { priority: 'low' }).then(() => {
        order.push('low');
      });
      const queuedNormal = service.renderComponent(component, { priority: 'normal' }).then(() => {
        order.push('normal');
      });

      controller.abort(new Error('thumbnail cancelled'));
      await expect(abortedLow).rejects.toThrow('thumbnail cancelled');

      try {
        releaseFirst();
        await first;
        await queuedNormal;
        releaseSecond();
        await second;
        await queuedLow;
        expect(order).toEqual(['normal', 'low']);
        expect(renderCalls).toBe(2);
      } finally {
        await fs.rm(appPath, { recursive: true, force: true });
      }
    });
  });

  describe('dispose', () => {
    it('should dispose without error', async () => {
      const service = new ComponentRendererService(mockConfig, TEST_APP_PATH, { host: createNodeStyleSystemHost() });

      await expect(service.dispose()).resolves.not.toThrow();
    });
  });
});
