import type { Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { BrowserInstance, IBrowserService } from '../../src/services/BrowserService';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ToolExecutor } from '../../src/services/ToolExecutor';
import { ClosePageTool } from '../../src/tools/ClosePageTool';

const MOCK_PAGE_ID = 'page-1';
const MOCK_BROWSER_ID = 'browser-1';
const INVALID_PAGE_ID = 'invalid-page';
const CONTENT_TYPE_TEXT = 'text';

function createMockPage(): Partial<Page> {
  return {
    isClosed: vi.fn().mockReturnValue(false),
    close: vi.fn().mockResolvedValue(undefined),
  };
}

function createMockPageEntry(id: string, mode: PageEntry['mode'] = 'playwright'): Partial<PageEntry> {
  return {
    id,
    mode,
    page: mode === 'playwright' ? (createMockPage() as Page) : undefined,
    url: 'https://example.com',
    title: 'Example Page',
    browserId: MOCK_BROWSER_ID,
    createdAt: new Date(),
  };
}

function createMockBrowserInstance(pageIds: string[] = [MOCK_PAGE_ID]): Partial<BrowserInstance> {
  return {
    id: MOCK_BROWSER_ID,
    currentPageId: pageIds[0] ?? null,
    pageIds: new Set(pageIds),
  };
}

describe('ClosePageTool', () => {
  let mockPageRegistry: Partial<IPageRegistry>;
  let mockBrowserService: Partial<IBrowserService>;
  let mockToolExecutor: Partial<ToolExecutor>;
  let tool: ClosePageTool;

  beforeEach(() => {
    mockPageRegistry = {
      get: vi.fn().mockReturnValue(createMockPageEntry(MOCK_PAGE_ID)),
      remove: vi.fn(),
      findByBrowser: vi.fn().mockReturnValue([]),
    };

    mockBrowserService = {
      getBrowser: vi.fn().mockReturnValue(createMockBrowserInstance()),
      closeBrowser: vi.fn().mockResolvedValue(undefined),
      handleLastPageClosed: vi.fn().mockResolvedValue({ profileStateSaved: false, browserClosed: true }),
      finalizeExtensionRecording: vi.fn().mockResolvedValue(undefined),
    };

    mockToolExecutor = {
      execute: vi.fn(),
    };

    tool = new ClosePageTool(
      mockPageRegistry as IPageRegistry,
      mockBrowserService as IBrowserService,
      mockToolExecutor as ToolExecutor,
    );
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe(ClosePageTool.TOOL_NAME);
    expect(definition.description).toBeDefined();
    expect(definition.inputSchema).toBeDefined();
    expect(definition.inputSchema.required).toContain('pageId');
  });

  it('should execute successfully and close page in playwright mode', async () => {
    const result = await tool.execute({
      pageId: MOCK_PAGE_ID,
    });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe(CONTENT_TYPE_TEXT);
    expect(result.isError).toBeFalsy();

    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.closedPageId).toBe(MOCK_PAGE_ID);
    expect(data.wasCurrentPage).toBe(true);
  });

  it('should close extension pages through the browser service', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(createMockPageEntry(MOCK_PAGE_ID, 'extension'));
    mockBrowserService.closeExtensionPage = vi
      .fn()
      .mockResolvedValue({ profileStateSaved: false, browserClosed: true });

    const result = await tool.execute({ pageId: MOCK_PAGE_ID });

    expect(mockBrowserService.closeExtensionPage).toHaveBeenCalledWith(MOCK_PAGE_ID);
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string).browserKeptOpen).toBe(
      false,
    );
  });

  it('should report a failed extension close', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(createMockPageEntry(MOCK_PAGE_ID, 'extension'));
    mockBrowserService.closeExtensionPage = vi.fn().mockRejectedValue(new Error('tab gone'));

    const result = await tool.execute({ pageId: MOCK_PAGE_ID });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('tab gone');
  });

  it('should report a profile browser as kept open on last page close', async () => {
    mockBrowserService.handleLastPageClosed = vi
      .fn()
      .mockResolvedValue({ profileStateSaved: true, browserClosed: false });

    const result = await tool.execute({
      pageId: MOCK_PAGE_ID,
    });

    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(mockBrowserService.handleLastPageClosed).toHaveBeenCalledWith(MOCK_BROWSER_ID);
    expect(data.browserKeptOpen).toBe(true);
    expect(data.profileStateSaved).toBe(true);
  });

  it('should not run last-page handling when other pages remain', async () => {
    mockBrowserService.getBrowser = vi
      .fn()
      .mockReturnValue(createMockBrowserInstance([MOCK_PAGE_ID, 'page-2']) as BrowserInstance);

    await tool.execute({ pageId: MOCK_PAGE_ID });

    expect(mockBrowserService.handleLastPageClosed).not.toHaveBeenCalled();
  });

  it('should handle page not found error', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(undefined);

    const result = await tool.execute({
      pageId: INVALID_PAGE_ID,
    });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain(INVALID_PAGE_ID);
  });

  it('should handle browser not found error', async () => {
    mockBrowserService.getBrowser = vi.fn().mockReturnValue(undefined);

    const result = await tool.execute({
      pageId: MOCK_PAGE_ID,
    });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain(MOCK_BROWSER_ID);
  });
});
