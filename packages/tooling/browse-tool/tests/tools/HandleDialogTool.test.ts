/**
 * HandleDialogTool Tests
 *
 * TESTING PATTERNS:
 * - Test tool metadata (name, description, schema)
 * - Test successful execution with valid inputs
 * - Test error handling with invalid inputs
 * - Mock services when testing tools
 */

import type { Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IBrowserService } from '../../src/services/BrowserService';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ToolExecutor } from '../../src/services/ToolExecutor.js';
import { HandleDialogTool } from '../../src/tools/HandleDialogTool';

function createMockPage(): Page {
  return {
    once: vi.fn(),
    off: vi.fn(),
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

describe('HandleDialogTool', () => {
  let mockPageRegistry: IPageRegistry;
  let mockBrowserService: Partial<IBrowserService>;
  let tool: HandleDialogTool;

  beforeEach(() => {
    mockPageRegistry = {
      get: vi.fn().mockReturnValue(createMockPageEntry('page-1')),
    } as unknown as IPageRegistry;

    mockBrowserService = {
      getBrowser: vi.fn().mockReturnValue(undefined),
    } as unknown as IBrowserService;

    const mockToolExecutor = {
      execute: vi
        .fn()
        .mockImplementation(
          (
            _toolName: string,
            pageId: string,
            _args: Record<string, unknown>,
            playwrightExecutor: () => Promise<any>,
          ) => {
            const entry = mockPageRegistry.get(pageId);
            if (!entry) {
              return { content: [{ type: 'text', text: `Page "${pageId}" not found` }], isError: true };
            }
            return playwrightExecutor();
          },
        ),
    } as unknown as ToolExecutor;

    tool = new HandleDialogTool(
      mockPageRegistry as IPageRegistry,
      mockBrowserService as IBrowserService,
      mockToolExecutor,
    );
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe('browser_handle_dialog');
    expect(definition.description).toContain('Handles JavaScript dialogs');
    expect(definition.inputSchema).toBeDefined();
    expect(definition.inputSchema.required).toBeDefined();
    expect(definition.inputSchema.required).toContain('accept');
  });

  it('should handle session not found error', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(undefined);

    const result = await tool.execute({
      pageId: 'invalid-page',
      accept: true,
    });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('not found');
  });

  it('should arm a dialog listener for the next dialog', async () => {
    const result = await tool.execute({
      pageId: 'page-1',
      accept: true,
      timeout: 100,
    });

    expect(result.isError).toBeFalsy();
    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.armed).toBe(true);
    expect(data.action).toBe('accept');
    expect(data.timeout).toBe(100);
  });
});
