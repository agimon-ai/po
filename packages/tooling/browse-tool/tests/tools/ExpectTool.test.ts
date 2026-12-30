/**
 * ExpectTool Tests
 *
 * TESTING PATTERNS:
 * - Test tool metadata (name, description, schema)
 * - Test successful execution with valid inputs
 * - Test error handling with invalid inputs
 * - Mock services when testing tools
 */

import path from 'node:path';

import type { Locator, Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeToolFs } from '../../src/container/index';
import type { IBrowserService } from '../../src/services/BrowserService';
import type { ExtensionTaskQueue } from '../../src/services/ExtensionTaskQueue';
import type { ExtensionToolDelegator } from '../../src/services/ExtensionToolDelegator';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import { ToolExecutor } from '../../src/services/ToolExecutor';
import { ExpectTool } from '../../src/tools/ExpectTool';

function createMockLocator(): Locator {
  return {
    // Mock locator methods are not needed since we mock the expect function behavior
  } as unknown as Locator;
}

function createMockPage(): Page {
  return {
    locator: vi.fn().mockReturnValue(createMockLocator()),
  } as unknown as Page;
}

function createMockPageEntry(id: string): PageEntry {
  return {
    id,
    page: createMockPage(),
    url: 'https://example.com',
    title: 'Example Page',
    browserId: 'browser-1',
    createdAt: new Date(),
  } as unknown as PageEntry;
}

describe('ExpectTool', () => {
  let mockPageRegistry: IPageRegistry;
  let mockBrowserService: Partial<IBrowserService>;
  let tool: ExpectTool;

  beforeEach(() => {
    mockPageRegistry = {
      get: vi.fn().mockReturnValue(createMockPageEntry('page-1')),
    } as unknown as IPageRegistry;

    mockBrowserService = {
      getBrowser: vi.fn().mockReturnValue(undefined),
    };

    tool = new ExpectTool(
      mockPageRegistry,
      mockBrowserService as IBrowserService,
      new ToolExecutor(
        mockPageRegistry,
        mockBrowserService as IBrowserService,
        {} as unknown as ExtensionToolDelegator,
        {} as never,
      ),
      {} as ExtensionTaskQueue,
      path,
      nodeToolFs(),
    );
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe('browser_expect');
    expect(definition.description).toContain('Playwright expect()');
    expect(definition.inputSchema).toBeDefined();
    expect(definition.inputSchema.required).toBeDefined();
    expect(definition.inputSchema.required).toContain('assertion');
  });

  it('should require selector for element-level assertions', async () => {
    const result = await tool.execute({
      pageId: 'page-1',
      assertion: 'toBeVisible',
      // No selector provided
    });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('Selector is required');
  });

  it('should handle session not found error', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(undefined);

    const result = await tool.execute({
      pageId: 'invalid-page',
      assertion: 'toBeVisible',
      selector: '#button',
    });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('not found');
  });
});
