import type { Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { BrowserInstance, IBrowserService } from '../../src/services/BrowserService';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ToolExecutor } from '../../src/services/ToolExecutor';
import { NewPageTool } from '../../src/tools/NewPageTool';

const TEST_BROWSER_ID = 'browser-1';
const TEST_PAGE_ID = 'page-1';
const TEST_NEW_PAGE_ID = 'page-2';
const INVALID_BROWSER_ID = 'invalid-browser';
const CONTENT_TYPE_TEXT = 'text';
const MOCK_DATE = new Date('2024-01-01T00:00:00.000Z');
const DEFAULT_BLANK_URL = 'about:blank';
const EMPTY_TITLE = '';
const ERROR_NOT_FOUND = 'not found';
const TOOL_DESCRIPTION_SUBSTRING = 'Creates a new page';
const EXPECTED_CONTENT_LENGTH = 1;

interface NewPageToolResponse {
  pageId: string;
  url: string;
  title: string;
  browserId: string;
  isActive: boolean;
}

function createMockPage(): Partial<Page> {
  return {
    url: vi.fn().mockReturnValue(DEFAULT_BLANK_URL),
    goto: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  };
}

function createMockPageEntry(id: string): Partial<PageEntry> {
  return {
    id,
    page: createMockPage() as Page,
    url: DEFAULT_BLANK_URL,
    title: EMPTY_TITLE,
    browserId: TEST_BROWSER_ID,
    createdAt: MOCK_DATE,
  };
}

function createMockBrowserInstance(mode: BrowserInstance['mode'] = 'playwright'): Partial<BrowserInstance> {
  return {
    id: TEST_BROWSER_ID,
    mode,
    pageIds: new Set([TEST_PAGE_ID]),
    currentPageId: TEST_PAGE_ID,
    createdAt: MOCK_DATE,
  };
}

describe('NewPageTool', () => {
  let mockPageRegistry: Partial<IPageRegistry>;
  let mockBrowserService: Partial<IBrowserService>;
  let mockToolExecutor: Partial<ToolExecutor>;
  let tool: NewPageTool;

  beforeEach(() => {
    mockPageRegistry = {
      get: vi.fn().mockReturnValue(createMockPageEntry(TEST_NEW_PAGE_ID)),
      registerExtensionPage: vi.fn().mockReturnValue(TEST_NEW_PAGE_ID),
      remove: vi.fn(),
      updateMetadata: vi.fn().mockResolvedValue(undefined),
    };

    mockBrowserService = {
      getBrowser: vi.fn().mockReturnValue(createMockBrowserInstance()),
      getOrCreateDefaultBrowser: vi.fn().mockResolvedValue(createMockBrowserInstance() as BrowserInstance),
      newPage: vi.fn().mockResolvedValue({ pageId: TEST_NEW_PAGE_ID, page: createMockPage() }),
      setCurrentPage: vi.fn(),
      recordBrowserActivity: vi.fn().mockReturnValue(true),
    };

    mockToolExecutor = {
      executeForBrowser: vi.fn(),
    };

    tool = new NewPageTool(
      mockPageRegistry as IPageRegistry,
      mockBrowserService as IBrowserService,
      mockToolExecutor as ToolExecutor,
    );
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe(NewPageTool.TOOL_NAME);
    expect(definition.description).toContain(TOOL_DESCRIPTION_SUBSTRING);
    expect(definition.inputSchema).toBeDefined();
  });

  it('should execute successfully and create new page in playwright mode', async () => {
    const result = await tool.execute({
      browserId: TEST_BROWSER_ID,
    });

    expect(result.content).toHaveLength(EXPECTED_CONTENT_LENGTH);
    expect(result.content[0].type).toBe(CONTENT_TYPE_TEXT);
    expect(result.isError).toBeFalsy();
    expect(mockBrowserService.newPage).toHaveBeenCalledWith(TEST_BROWSER_ID);
    expect(mockBrowserService.setCurrentPage).toHaveBeenCalledWith(TEST_BROWSER_ID, TEST_NEW_PAGE_ID);

    const data = JSON.parse(
      result.content.filter((item) => item.type === 'text')[0].text as string,
    ) as NewPageToolResponse;
    expect(data.pageId).toBe(TEST_NEW_PAGE_ID);
    expect(data.browserId).toBe(TEST_BROWSER_ID);
  });

  it('should open extension pages through the browser service', async () => {
    const extensionBrowser = createMockBrowserInstance('extension') as BrowserInstance;
    mockBrowserService.getBrowser = vi.fn().mockReturnValue(extensionBrowser);
    mockBrowserService.openExtensionPage = vi.fn().mockImplementation(async () => {
      extensionBrowser.currentPageId = TEST_NEW_PAGE_ID;
      return { pageId: TEST_NEW_PAGE_ID, url: 'https://example.com/new', title: 'New Tab' };
    });

    const result = await tool.execute({ browserId: TEST_BROWSER_ID, url: 'https://example.com/new' });

    expect(mockBrowserService.openExtensionPage).toHaveBeenCalledWith(TEST_BROWSER_ID, 'https://example.com/new', true);
    const data = JSON.parse(
      result.content.filter((item) => item.type === 'text')[0].text as string,
    ) as NewPageToolResponse;
    expect(data).toMatchObject({
      pageId: TEST_NEW_PAGE_ID,
      browserId: TEST_BROWSER_ID,
      url: 'https://example.com/new',
      isActive: true,
    });
  });

  it('should report a failed extension open', async () => {
    mockBrowserService.getBrowser = vi.fn().mockReturnValue(createMockBrowserInstance('extension'));
    mockBrowserService.openExtensionPage = vi.fn().mockRejectedValue(new Error('failed'));

    const result = await tool.execute({ browserId: TEST_BROWSER_ID });

    expect(result.isError).toBe(true);
  });

  it('should handle browser not found error', async () => {
    mockBrowserService.getBrowser = vi.fn().mockReturnValue(undefined);

    const result = await tool.execute({
      browserId: INVALID_BROWSER_ID,
    });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain(ERROR_NOT_FOUND);
  });
});
