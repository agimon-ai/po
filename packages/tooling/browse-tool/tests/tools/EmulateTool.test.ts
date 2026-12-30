/**
 * EmulateTool Tests
 *
 * TESTING PATTERNS:
 * - Test tool metadata (name, description, schema)
 * - Test successful execution with valid inputs
 * - Test error handling with invalid inputs
 * - Mock services when testing tools
 */

import type { BrowserContext, Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IBrowserService } from '../../src/services/BrowserService.js';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ToolExecutor } from '../../src/services/ToolExecutor.js';
import { EmulateTool } from '../../src/tools/EmulateTool';

function createMockContext(): BrowserContext {
  return {
    setGeolocation: vi.fn().mockResolvedValue(undefined),
    setOffline: vi.fn().mockResolvedValue(undefined),
  } as unknown as BrowserContext;
}

function createMockPage(): Page {
  return {
    emulateMedia: vi.fn().mockResolvedValue(undefined),
  } as unknown as Page;
}

function createMockPageEntry(id: string): PageEntry {
  return {
    id,
    page: createMockPage(),
    context: createMockContext(),
    url: 'https://example.com',
    title: 'Example Page',
    browserId: 'browser-1',
    createdAt: new Date(),
  } as unknown as PageEntry;
}

describe('EmulateTool', () => {
  let mockPageRegistry: IPageRegistry;
  let mockBrowserService: Partial<IBrowserService>;
  let mockToolExecutor: ToolExecutor;
  let tool: EmulateTool;

  beforeEach(() => {
    mockPageRegistry = {
      get: vi.fn().mockReturnValue(createMockPageEntry('page-1')),
    } as unknown as IPageRegistry;

    mockBrowserService = {
      getBrowser: vi.fn().mockReturnValue(undefined),
    } as unknown as IBrowserService;

    mockToolExecutor = {
      execute: vi
        .fn()
        .mockImplementation(
          (
            _toolName: string,
            pageId: string,
            _args: Record<string, unknown>,
            playwrightExecutor: () => Promise<unknown>,
          ) => {
            const entry = mockPageRegistry.get(pageId);
            if (!entry) {
              return { content: [{ type: 'text', text: `Page "${pageId}" not found` }], isError: true };
            }
            return playwrightExecutor();
          },
        ),
    } as unknown as ToolExecutor;

    tool = new EmulateTool(mockPageRegistry as IPageRegistry, mockBrowserService as IBrowserService, mockToolExecutor);
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe('browser_emulate');
    expect(definition.description).toContain('Emulates device characteristics');
    expect(definition.inputSchema).toBeDefined();
    expect(definition.inputSchema.required).toContain('pageId');
  });

  it('should execute successfully with color scheme', async () => {
    const result = await tool.execute({
      pageId: 'page-1',
      colorScheme: 'dark',
    });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe('text');
    expect(result.isError).toBeFalsy();

    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.success).toBe(true);
    expect(data.appliedSettings.colorScheme).toBe('dark');
  });

  it('should handle session not found error', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(undefined);

    const result = await tool.execute({
      pageId: 'invalid-page',
    });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('not found');
  });
});
