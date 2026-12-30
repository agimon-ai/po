import type { Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IBrowserService } from '../../src/services/BrowserService';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ToolExecutor } from '../../src/services/ToolExecutor';
import { SelectPageTool } from '../../src/tools/SelectPageTool';

const MOCK_PAGE_ID = 'page-2';
const MOCK_BROWSER_ID = 'browser-1';
const INVALID_PAGE_ID = 'invalid-page';
const CONTENT_TYPE_TEXT = 'text';
const MOCK_PAGE_URL = 'https://example.com';
const MOCK_PAGE_TITLE = 'Example Page';

function createMockPage(): Partial<Page> {
  return {};
}

function createMockPageEntry(id: string, mode: PageEntry['mode'] = 'playwright'): Partial<PageEntry> {
  return {
    id,
    mode,
    page: mode === 'playwright' ? (createMockPage() as Page) : undefined,
    url: MOCK_PAGE_URL,
    title: MOCK_PAGE_TITLE,
    browserId: MOCK_BROWSER_ID,
    createdAt: new Date(),
  };
}

describe('SelectPageTool', () => {
  let mockPageRegistry: Partial<IPageRegistry>;
  let mockBrowserService: Partial<IBrowserService>;
  let mockToolExecutor: Partial<ToolExecutor>;
  let tool: SelectPageTool;

  beforeEach(() => {
    mockPageRegistry = {
      get: vi.fn().mockReturnValue(createMockPageEntry(MOCK_PAGE_ID)),
      updateMetadata: vi.fn().mockResolvedValue(undefined),
    };

    mockBrowserService = {
      setCurrentPage: vi.fn(),
      recordBrowserActivity: vi.fn().mockReturnValue(true),
    };

    mockToolExecutor = {
      execute: vi.fn(),
    };

    tool = new SelectPageTool(
      mockPageRegistry as IPageRegistry,
      mockBrowserService as IBrowserService,
      mockToolExecutor as ToolExecutor,
    );
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe(SelectPageTool.TOOL_NAME);
    expect(definition.description).toBeDefined();
    expect(definition.inputSchema).toBeDefined();
    expect(definition.inputSchema.required).toContain('pageId');
  });

  it('should execute successfully and switch active page in playwright mode', async () => {
    const result = await tool.execute({
      pageId: MOCK_PAGE_ID,
    });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe(CONTENT_TYPE_TEXT);
    expect(result.isError).toBeFalsy();
    expect(mockBrowserService.setCurrentPage).toHaveBeenCalledWith(MOCK_BROWSER_ID, MOCK_PAGE_ID);
    expect(mockBrowserService.recordBrowserActivity).toHaveBeenCalledWith(MOCK_BROWSER_ID, MOCK_PAGE_ID);

    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.pageId).toBe(MOCK_PAGE_ID);
  });

  it('should delegate page selection in extension mode', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(createMockPageEntry(MOCK_PAGE_ID, 'extension'));
    mockToolExecutor.execute = vi.fn().mockResolvedValue({
      content: [{ type: 'text', text: 'selected' }],
    });

    const result = await tool.execute({
      pageId: MOCK_PAGE_ID,
    });

    expect(mockToolExecutor.execute).toHaveBeenCalledWith(
      SelectPageTool.TOOL_NAME,
      MOCK_PAGE_ID,
      { pageId: MOCK_PAGE_ID },
      expect.any(Function),
    );
    expect(result.isError).toBeFalsy();
    expect(mockBrowserService.setCurrentPage).toHaveBeenCalledWith(MOCK_BROWSER_ID, MOCK_PAGE_ID);
  });

  it('should handle page not found error', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(undefined);

    const result = await tool.execute({
      pageId: INVALID_PAGE_ID,
    });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain(INVALID_PAGE_ID);
  });
});
