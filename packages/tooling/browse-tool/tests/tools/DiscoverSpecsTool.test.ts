/**
 * DiscoverSpecsTool Tests
 *
 * TESTING PATTERNS:
 * - Unit tests with mocked services
 * - Test each method independently
 * - Cover success cases, edge cases, and error handling
 *
 * CODING STANDARDS:
 * - Use descriptive test names (should...)
 * - Arrange-Act-Assert pattern
 * - Mock external dependencies
 * - Test behavior, not implementation
 */

import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { E2EProject, ISpecDiscoveryService, SpecInfo } from '../../src/services/SpecDiscoveryService';
import { DiscoverSpecsTool } from '../../src/tools/DiscoverSpecsTool';

describe('DiscoverSpecsTool', () => {
  let tool: DiscoverSpecsTool;
  let mockSpecDiscoveryService: ISpecDiscoveryService;

  const mockProjects: E2EProject[] = [
    {
      name: 'test-e2e',
      path: '/workspace/apps/test-e2e',
      configPath: '/workspace/apps/test-e2e/playwright.config.ts',
      testDir: 'tests',
      specs: [
        {
          name: 'auth.spec.ts',
          path: '/workspace/apps/test-e2e/tests/auth.spec.ts',
          relativePath: 'tests/auth.spec.ts',
          hasArgsSchema: false,
        },
        {
          name: 'dashboard.spec.ts',
          path: '/workspace/apps/test-e2e/tests/dashboard.spec.ts',
          relativePath: 'tests/dashboard.spec.ts',
          hasArgsSchema: true,
        },
      ],
    },
  ];

  const mockSpecs: SpecInfo[] = [
    {
      name: 'auth.spec.ts',
      path: '/workspace/apps/test-e2e/tests/auth.spec.ts',
      relativePath: 'tests/auth.spec.ts',
      hasArgsSchema: false,
    },
  ];

  beforeEach(() => {
    mockSpecDiscoveryService = {
      discoverProjects: vi.fn().mockResolvedValue(mockProjects),
      getProjectSpecs: vi.fn().mockResolvedValue(mockProjects[0].specs),
      getSpecInfo: vi.fn().mockResolvedValue(mockSpecs[0]),
      filterSpecs: vi.fn().mockResolvedValue(mockSpecs),
    };

    tool = new DiscoverSpecsTool(mockSpecDiscoveryService, path);
  });

  describe('getDefinition', () => {
    it('should return tool definition with correct name', () => {
      const definition = tool.getDefinition();

      expect(definition.name).toBe('discover_specs');
    });

    it('should have description', () => {
      const definition = tool.getDefinition();

      expect(definition.description).toBeTruthy();
      expect(definition.description).toContain('e2e projects');
    });

    it('should define input schema with optional properties', () => {
      const definition = tool.getDefinition();

      expect(definition.inputSchema.type).toBe('object');
      expect(definition.inputSchema.properties).toHaveProperty('basePath');
      expect(definition.inputSchema.properties).toHaveProperty('projectName');
      expect(definition.inputSchema.properties).toHaveProperty('specPattern');
      expect(definition.inputSchema.properties).toHaveProperty('includeMetadata');
    });
  });

  describe('execute', () => {
    it('should discover all projects when no filters provided', async () => {
      const result = await tool.execute({ basePath: '/workspace' });

      expect(mockSpecDiscoveryService.discoverProjects).toHaveBeenCalled();
      expect(result.isError).toBeUndefined();

      const content = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
      expect(content.totalProjects).toBe(1);
      expect(content.projects[0].name).toBe('test-e2e');
    });

    it('should use filterSpecs when projectName is provided', async () => {
      const result = await tool.execute({ basePath: '/workspace', projectName: 'test-e2e' });

      expect(mockSpecDiscoveryService.filterSpecs).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ projectName: 'test-e2e' }),
      );
      expect(result.isError).toBeUndefined();

      const content = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
      expect(content.filter.projectName).toBe('test-e2e');
    });

    it('should use filterSpecs when specPattern is provided', async () => {
      const result = await tool.execute({ basePath: '/workspace', specPattern: 'auth*' });

      expect(mockSpecDiscoveryService.filterSpecs).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ specPattern: 'auth*' }),
      );
      expect(result.isError).toBeUndefined();

      const content = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
      expect(content.filter.specPattern).toBe('auth*');
    });

    it('should use custom basePath when provided', async () => {
      const customPath = '/custom/workspace';
      await tool.execute({ basePath: customPath });

      expect(mockSpecDiscoveryService.discoverProjects).toHaveBeenCalledWith(customPath);
    });

    it('should include metadata by default', async () => {
      const result = await tool.execute({ basePath: '/workspace' });

      const content = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
      expect(content.projects[0].specs[0]).toHaveProperty('hasArgsSchema');
    });

    it('should exclude metadata when includeMetadata is false', async () => {
      const result = await tool.execute({ basePath: '/workspace', includeMetadata: false });

      const content = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
      expect(content.projects[0].specs[0]).not.toHaveProperty('hasArgsSchema');
    });

    it('should handle errors gracefully', async () => {
      mockSpecDiscoveryService.discoverProjects = vi.fn().mockRejectedValue(new Error('Discovery failed'));

      const result = await tool.execute({ basePath: '/workspace' });

      expect(result.isError).toBe(true);
      expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('Discovery failed');
    });

    it('should return totalSpecs count', async () => {
      const result = await tool.execute({ basePath: '/workspace' });

      const content = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
      expect(content.totalSpecs).toBe(2);
    });

    it('should return specCount per project', async () => {
      const result = await tool.execute({ basePath: '/workspace' });

      const content = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
      expect(content.projects[0].specCount).toBe(2);
    });
  });
});
