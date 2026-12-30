/**
 * UploadFileTool Tests
 */

import type { Locator, Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IBrowserService } from '../../src/services/BrowserService';
import type { IElementLocatorService } from '../../src/services/ElementLocatorService';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ToolExecutor } from '../../src/services/ToolExecutor.js';
import { UploadFileTool } from '../../src/tools/UploadFileTool';

function createMockLocator(): Locator {
  return { setInputFiles: vi.fn().mockResolvedValue(undefined) } as unknown as Locator;
}

function createMockPage(): Page {
  return {} as unknown as Page;
}

function createMockPageEntry(): PageEntry {
  return { id: 'page-1', page: createMockPage() } as unknown as PageEntry;
}

describe('UploadFileTool', () => {
  let mockPageRegistry: IPageRegistry;
  let mockBrowserService: Partial<IBrowserService>;
  let mockElementLocator: IElementLocatorService;
  let tool: UploadFileTool;

  beforeEach(() => {
    mockPageRegistry = { get: vi.fn().mockReturnValue(createMockPageEntry()) } as unknown as IPageRegistry;
    mockBrowserService = {};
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
    mockElementLocator = {
      locate: vi.fn().mockResolvedValue(createMockLocator()),
    } as unknown as IElementLocatorService;
    tool = new UploadFileTool(
      mockPageRegistry as IPageRegistry,
      mockBrowserService as IBrowserService,
      mockToolExecutor,
      mockElementLocator as IElementLocatorService,
    );
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe('browser_upload_file');
    expect(definition.description).toContain('Uploads');
    expect(definition.inputSchema).toBeDefined();
  });

  it('should execute successfully', async () => {
    const result = await tool.execute({
      pageId: 'page-1',
      selector: 'input[type=file]',
      files: '/path/to/file.txt',
    });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe('text');
    expect(result.isError).toBeFalsy();
  });

  it('should handle errors gracefully', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(undefined);
    const result = await tool.execute({
      pageId: 'invalid',
      selector: 'input[type=file]',
      files: '/path/to/file.txt',
    });
    expect(result.isError).toBe(true);
  });
});
