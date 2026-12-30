import type { Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeAsyncContext } from '../../src/container/index';
import type { BrowserInstance, IBrowserService } from '../../src/services/BrowserService';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ToolExecutor } from '../../src/services/ToolExecutor.js';
import { ListPagesTool } from '../../src/tools/ListPagesTool';
import { bindOwnerAsyncContext, runWithOwner } from '../../src/utils/ownerContext';

bindOwnerAsyncContext(nodeAsyncContext());

const MOCK_PAGE_ID = 'page-1';
const MOCK_PAGE_ID_2 = 'page-2';
const MOCK_BROWSER_ID = 'browser-1';
const INVALID_BROWSER_ID = 'invalid-browser';
const CONTENT_TYPE_TEXT = 'text';

function createMockPage(): Partial<Page> {
  return {};
}

function createMockPageEntry(id: string): Partial<PageEntry> {
  return {
    id,
    page: createMockPage() as Page,
    url: 'https://example.com',
    title: 'Example Page',
    browserId: MOCK_BROWSER_ID,
    profileName: undefined,
    createdAt: new Date(),
  };
}

function createMockBrowserInstance(): Partial<BrowserInstance> {
  return {
    id: MOCK_BROWSER_ID,
    currentPageId: MOCK_PAGE_ID,
    pageIds: new Set([MOCK_PAGE_ID, MOCK_PAGE_ID_2]),
  };
}

describe('ListPagesTool', () => {
  let mockPageRegistry: Partial<IPageRegistry>;
  let mockBrowserService: Partial<IBrowserService>;
  let tool: ListPagesTool;

  beforeEach(() => {
    mockPageRegistry = {
      get: vi.fn().mockReturnValue(createMockPageEntry(MOCK_PAGE_ID)),
      findByBrowser: vi.fn().mockReturnValue([createMockPageEntry(MOCK_PAGE_ID), createMockPageEntry(MOCK_PAGE_ID_2)]),
      updateMetadata: vi.fn().mockResolvedValue(undefined),
    };

    mockBrowserService = {
      getBrowser: vi.fn().mockReturnValue(createMockBrowserInstance()),
    };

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
            const entry = mockPageRegistry.get!(pageId);
            if (!entry) {
              return { content: [{ type: 'text', text: `Page "${pageId}" not found` }], isError: true };
            }
            return playwrightExecutor();
          },
        ),
      executeForBrowser: vi
        .fn()
        .mockImplementation(
          (
            _toolName: string,
            browserId: string,
            _args: Record<string, unknown>,
            playwrightExecutor: () => Promise<unknown>,
          ) => {
            const browser = mockBrowserService.getBrowser!(browserId);
            if (!browser) {
              return { content: [{ type: 'text', text: `Browser "${browserId}" not found` }], isError: true };
            }
            return playwrightExecutor();
          },
        ),
    } as unknown as ToolExecutor;

    tool = new ListPagesTool(
      mockPageRegistry as IPageRegistry,
      mockBrowserService as IBrowserService,
      mockToolExecutor,
    );
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe(ListPagesTool.TOOL_NAME);
    expect(definition.description).toBeDefined();
    expect(definition.inputSchema).toBeDefined();
    expect(definition.inputSchema.required).toContain('browserId');
  });

  it('should execute successfully and return page list', async () => {
    const result = await tool.execute({ browserId: MOCK_BROWSER_ID });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe(CONTENT_TYPE_TEXT);
    expect(result.isError).toBeFalsy();
    expect(mockBrowserService.getBrowser).toHaveBeenCalledWith(MOCK_BROWSER_ID);
    expect(mockPageRegistry.findByBrowser).toHaveBeenCalledWith(MOCK_BROWSER_ID);

    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.browserId).toBe(MOCK_BROWSER_ID);
    expect(data.pageCount).toBe(2);
    expect(data.pages).toHaveLength(2);
  });

  it('should handle browser not found error', async () => {
    mockBrowserService.getBrowser = vi.fn().mockReturnValue(undefined);

    const result = await tool.execute({ browserId: INVALID_BROWSER_ID });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain(INVALID_BROWSER_ID);
  });

  it('should indicate active page correctly', async () => {
    const result = await tool.execute({ browserId: MOCK_BROWSER_ID });

    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.currentPageId).toBe(MOCK_PAGE_ID);
  });

  describe('page ownership', () => {
    it('hides tabs belonging to another agent but keeps our own and unowned ones', async () => {
      const mine = { ...createMockPageEntry(MOCK_PAGE_ID), ownerId: 'agent-mine' };
      const theirs = { ...createMockPageEntry(MOCK_PAGE_ID_2), ownerId: 'agent-other' };
      const unowned = { ...createMockPageEntry('page-3') };
      (mockPageRegistry.findByBrowser as ReturnType<typeof vi.fn>).mockReturnValue([mine, theirs, unowned]);
      (mockPageRegistry.get as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
        [mine, theirs, unowned].find((entry) => entry.id === id),
      );

      const result = await runWithOwner('agent-mine', () => tool.execute({ browserId: MOCK_BROWSER_ID }));

      const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
      const listedIds = data.pages.map((page: { pageId: string }) => page.pageId);
      expect(listedIds).toEqual([MOCK_PAGE_ID, 'page-3']);
    });

    it('lists every tab when the caller is unscoped', async () => {
      const mine = { ...createMockPageEntry(MOCK_PAGE_ID), ownerId: 'agent-mine' };
      const theirs = { ...createMockPageEntry(MOCK_PAGE_ID_2), ownerId: 'agent-other' };
      (mockPageRegistry.findByBrowser as ReturnType<typeof vi.fn>).mockReturnValue([mine, theirs]);
      (mockPageRegistry.get as ReturnType<typeof vi.fn>).mockImplementation((id: string) =>
        [mine, theirs].find((entry) => entry.id === id),
      );

      const result = await tool.execute({ browserId: MOCK_BROWSER_ID });

      const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
      expect(data.pages).toHaveLength(2);
    });
  });
});
