/**
 * GetUiComponentService Tests
 *
 * TESTING PATTERNS:
 * - Unit tests with mocked dependencies
 * - Test input validation independently
 * - Cover success cases, edge cases, and error handling
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Arrange-Act-Assert pattern
 * - Mock external dependencies
 * - Test behavior, not implementation
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

// Mock dependencies before importing the service
vi.mock('../../../src/utils/log', () => ({
  log: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// Spread the real module so constants stay in sync; only the I/O call is faked.
vi.mock('../../../src/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/config')>()),
  getAppDesignSystemConfig: vi.fn(),
}));

import { GetUiComponentService } from '../../../src/services/GetUiComponentService';
import { getAppDesignSystemConfig } from '../../../src/config';
import type { ComponentRendererService } from '../../../src/services/ComponentRendererService';
import type { StoriesIndexService } from '../../../src/services/StoriesIndexService';
import type { GetUiComponentInput } from '../../../src/services/GetUiComponentService/types';

const COMPONENT_INFO = {
  title: 'Components/TestCard',
  filePath: '/nonexistent/TestCard.stories.tsx',
  fileHash: 'hash',
  tags: ['style-system'],
  stories: ['Playground'],
  meta: { title: 'Components/TestCard' },
};

describe('GetUiComponentService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('input validation', () => {
    it('should throw error when componentName is empty', async () => {
      const service = new GetUiComponentService();
      const input: GetUiComponentInput = {
        componentName: '',
        appPath: 'apps/test-app',
      };

      await expect(service.getComponent(input)).rejects.toThrow(
        'componentName is required and must be a non-empty string',
      );
    });

    it('should throw error when componentName is not a string', async () => {
      const service = new GetUiComponentService();
      const input = {
        componentName: 123,
        appPath: 'apps/test-app',
      } as unknown as GetUiComponentInput;

      await expect(service.getComponent(input)).rejects.toThrow(
        'componentName is required and must be a non-empty string',
      );
    });

    it('should throw error when appPath is empty', async () => {
      const service = new GetUiComponentService();
      const input: GetUiComponentInput = {
        componentName: 'Button',
        appPath: '',
      };

      await expect(service.getComponent(input)).rejects.toThrow('appPath is required and must be a non-empty string');
    });

    it('should throw error when appPath is not a string', async () => {
      const service = new GetUiComponentService();
      const input = {
        componentName: 'Button',
        appPath: null,
      } as unknown as GetUiComponentInput;

      await expect(service.getComponent(input)).rejects.toThrow('appPath is required and must be a non-empty string');
    });

    it('should throw error when storyName is not a string', async () => {
      const service = new GetUiComponentService();
      const input = {
        componentName: 'Button',
        appPath: 'apps/test-app',
        storyName: 123,
      } as unknown as GetUiComponentInput;

      await expect(service.getComponent(input)).rejects.toThrow('storyName must be a string');
    });

    it('should throw error when darkMode is not a boolean', async () => {
      const service = new GetUiComponentService();
      const input = {
        componentName: 'Button',
        appPath: 'apps/test-app',
        darkMode: 'true',
      } as unknown as GetUiComponentInput;

      await expect(service.getComponent(input)).rejects.toThrow('darkMode must be a boolean');
    });

    it.each([
      ['width', 0],
      ['height', 7681],
      ['width', 320.5],
    ] as const)('should reject unsafe %s values', async (property, value) => {
      const service = new GetUiComponentService();
      const input = {
        componentName: 'Button',
        appPath: 'apps/test-app',
        [property]: value,
      } as GetUiComponentInput;

      await expect(service.getComponent(input)).rejects.toThrow(`${property} must be a positive integer`);
    });
  });

  describe('render resolution', () => {
    it('should enforce a fixed app color scheme and apply viewport precedence', async () => {
      vi.mocked(getAppDesignSystemConfig).mockResolvedValue({
        type: 'tailwind',
        bundler: 'vite-react-native',
        colorScheme: 'dark',
        viewport: { width: 400, height: 900 },
      });
      const renderComponent = vi.fn(async () => ({
        imagePath: '/tmp/component.png',
        html: '<html></html>',
        componentInfo: COMPONENT_INFO,
        width: 430,
        height: 900,
      }));
      const dispose = vi.fn(async () => undefined);
      const storiesIndex = {
        initialize: vi.fn(async () => ({ totalFiles: 1, successCount: 1, failureCount: 0, failures: [] })),
        findComponentByName: vi.fn(() => COMPONENT_INFO),
      } as unknown as StoriesIndexService;
      const renderer = { renderComponent, dispose } as unknown as ComponentRendererService;
      const service = new GetUiComponentService(
        {},
        () => storiesIndex,
        () => renderer,
      );

      const result = await service.getComponent({
        componentName: 'TestCard',
        appPath: 'apps/native-app',
        darkMode: false,
        width: 430,
      });

      expect(renderComponent).toHaveBeenCalledWith(
        COMPONENT_INFO,
        expect.objectContaining({ darkMode: true, width: 430, height: 900 }),
      );
      expect(result).toMatchObject({
        colorScheme: 'dark',
        viewport: { width: 430, height: 900 },
        dimensions: '430x900px',
      });
      expect(dispose).toHaveBeenCalledOnce();
      expect(storiesIndex.findComponentByName).toHaveBeenCalledWith('TestCard', 'apps/native-app');
    });

    it('should default automatic native apps to a mobile viewport and light mode', async () => {
      vi.mocked(getAppDesignSystemConfig).mockResolvedValue({
        type: 'tailwind',
        bundler: 'vite-react-native',
        colorScheme: 'automatic',
      });
      const renderComponent = vi.fn(async () => ({
        imagePath: '/tmp/component.png',
        html: '<html></html>',
        componentInfo: COMPONENT_INFO,
        width: 393,
        height: 852,
      }));
      const storiesIndex = {
        initialize: vi.fn(async () => ({ totalFiles: 1, successCount: 1, failureCount: 0, failures: [] })),
        findComponentByName: vi.fn(() => COMPONENT_INFO),
      } as unknown as StoriesIndexService;
      const renderer = {
        renderComponent,
        dispose: vi.fn(async () => undefined),
      } as unknown as ComponentRendererService;
      const service = new GetUiComponentService(
        {},
        () => storiesIndex,
        () => renderer,
      );

      const result = await service.getComponent({ componentName: 'TestCard', appPath: 'apps/native-app' });

      expect(renderComponent).toHaveBeenCalledWith(
        COMPONENT_INFO,
        expect.objectContaining({ darkMode: false, width: 393, height: 852 }),
      );
      expect(result.colorScheme).toBe('light');
      expect(result.viewport).toEqual({ width: 393, height: 852 });
    });
  });

  describe('story resolution', () => {
    function buildService(stories: string[]) {
      const componentInfo = { ...COMPONENT_INFO, stories, storyExports: stories };
      vi.mocked(getAppDesignSystemConfig).mockResolvedValue({
        type: 'tailwind',
        bundler: 'vite-react',
        colorScheme: 'light',
      });
      const renderComponent = vi.fn(async () => ({
        imagePath: '/tmp/component.png',
        html: '<html></html>',
        componentInfo,
        width: 1280,
        height: 720,
      }));
      const dispose = vi.fn(async () => undefined);
      const storiesIndex = {
        initialize: vi.fn(async () => ({ totalFiles: 1, successCount: 1, failureCount: 0, failures: [] })),
        findComponentByName: vi.fn(() => componentInfo),
        getComponentByFilePath: vi.fn(() => componentInfo),
      } as unknown as StoriesIndexService;
      const service = new GetUiComponentService(
        {},
        () => storiesIndex,
        () => ({ renderComponent, dispose }) as unknown as ComponentRendererService,
      );

      return { service, renderComponent, dispose };
    }

    it('binds exact exports and forwards the validated selector', async () => {
      const { service, renderComponent } = buildService(['Primary']);
      const input = {
        storyPath: 'Test.stories.tsx',
        componentName: 'TestCard',
        appPath: 'apps/test-app',
        selector: '#target',
      };
      await expect(service.getComponent({ ...input, storyExport: 'primary' })).rejects.toThrow('Story export');
      expect(renderComponent).not.toHaveBeenCalled();
      await expect(service.getComponent({ ...input, storyExport: 'Primary' })).resolves.toMatchObject({
        storyExport: 'Primary',
        renderHostPath: input.appPath,
        resolvedColorScheme: 'light',
      });
      expect(renderComponent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ selector: '#target', storyName: 'Primary' }),
      );
    });
    it('should render the exact story when the name matches', async () => {
      const { service, renderComponent } = buildService(['Playground', 'Loading']);

      const result = await service.getComponent({
        componentName: 'TestCard',
        appPath: 'apps/test-app',
        storyName: 'Loading',
      });

      expect(result.renderedStory).toBe('Loading');
      expect(renderComponent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ storyName: 'Loading' }),
      );
    });

    it('should render the story whose display name matches the export name, but only when unique', async () => {
      const { service, renderComponent } = buildService(['Series Break', 'Playground']);

      const result = await service.getComponent({
        componentName: 'TestCard',
        appPath: 'apps/test-app',
        storyName: 'SeriesBreak',
      });
      expect(result.renderedStory).toBe('Series Break');
      expect(renderComponent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ storyName: 'Series Break' }),
      );

      const ambiguous = buildService(['Series Break', 'SeriesBreak ', 'Playground']);
      await expect(
        ambiguous.service.getComponent({
          componentName: 'TestCard',
          appPath: 'apps/test-app',
          storyName: 'seriesbreak',
        }),
      ).rejects.toThrow(/seriesbreak.*Series Break/s);
      expect(ambiguous.renderComponent).not.toHaveBeenCalled();
    });

    it('should name every available story when the requested one is unknown', async () => {
      const { service } = buildService(['Playground', 'Loading', 'Error']);

      await expect(
        service.getComponent({ componentName: 'TestCard', appPath: 'apps/test-app', storyName: 'DoesNotExist' }),
      ).rejects.toThrow('Available stories: Playground, Loading, Error');
    });

    it('should still resolve the default story when storyName is omitted', async () => {
      const { service } = buildService(['Playground', 'Loading']);

      const result = await service.getComponent({ componentName: 'TestCard', appPath: 'apps/test-app' });

      expect(result.renderedStory).toBe('Playground');
    });

    it('should throw a distinct error naming the component when it has no indexed stories', async () => {
      const { service } = buildService([]);

      await expect(service.getComponent({ componentName: 'TestCard', appPath: 'apps/test-app' })).rejects.toThrow(
        'Component "Components/TestCard" has no indexed stories',
      );
    });

    it('should not dispose a renderer that was never created', async () => {
      const { service, dispose } = buildService(['Playground']);

      await expect(
        service.getComponent({ componentName: 'TestCard', appPath: 'apps/test-app', storyName: 'Missing' }),
      ).rejects.toThrow('Story "Missing" not found');
      expect(dispose).not.toHaveBeenCalled();
    });
  });

  describe('constructor', () => {
    it('should create instance with default config', () => {
      const service = new GetUiComponentService();
      expect(service).toBeDefined();
      expect(service).toBeInstanceOf(GetUiComponentService);
    });

    it('should create instance with custom config', () => {
      const service = new GetUiComponentService({
        defaultStoryName: 'CustomStory',
        defaultDarkMode: true,
        defaultWidth: 1920,
        defaultHeight: 1080,
      });
      expect(service).toBeDefined();
      expect(service).toBeInstanceOf(GetUiComponentService);
    });
  });
});
