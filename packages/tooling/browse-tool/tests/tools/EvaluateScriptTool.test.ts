/**
 * EvaluateScriptTool Tests
 *
 * TESTING PATTERNS:
 * - Test tool metadata (name, description, schema)
 * - Test successful execution with valid inputs
 * - Test error handling with invalid inputs
 * - Mock services when testing tools
 */

import path from 'node:path';

import type { Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeToolFs } from '../../src/container/index.js';
import type { IBrowserService } from '../../src/services/BrowserService';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ToolExecutor } from '../../src/services/ToolExecutor.js';
import { EvaluateScriptTool } from '../../src/tools/EvaluateScriptTool';

function createMockPage(): Page {
  return {
    evaluate: vi.fn().mockResolvedValue({ title: 'Test Page' }),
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

describe('EvaluateScriptTool', () => {
  let mockPageRegistry: IPageRegistry;
  let mockBrowserService: IBrowserService;
  let tool: EvaluateScriptTool;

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

    tool = new EvaluateScriptTool(mockPageRegistry, mockBrowserService, mockToolExecutor, path, nodeToolFs());
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe('browser_evaluate_script');
    expect(definition.description).toContain('Executes JavaScript code');
    expect(definition.inputSchema).toBeDefined();
    expect(definition.inputSchema.required).toBeDefined();
    expect(definition.inputSchema.required).toContain('script');
  });

  it('should execute script successfully', async () => {
    const result = await tool.execute({
      pageId: 'page-1',
      script: 'document.title',
    });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe('text');
    expect(result.isError).toBeFalsy();
    expect(result.content.filter((item) => item.type === 'text')[0].text).toBe('{\n  "title": "Test Page"\n}');
  });

  it('returns text when a side-effect script evaluates to undefined', async () => {
    const entry = createMockPageEntry('page-1');
    vi.mocked(entry.page!.evaluate).mockResolvedValue(undefined);
    vi.mocked(mockPageRegistry.get).mockReturnValue(entry);
    const result = await tool.execute({ pageId: 'page-1', script: 'void 0' });
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([{ type: 'text', text: 'undefined' }]);
  });

  it('should handle session not found error', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(undefined);

    const result = await tool.execute({
      pageId: 'invalid-page',
      script: 'document.title',
    });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('not found');
  });
});
