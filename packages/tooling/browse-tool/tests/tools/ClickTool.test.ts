import type { Locator, Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IBrowserService } from '../../src/services/BrowserService';
import type { IElementLocatorService } from '../../src/services/ElementLocatorService';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ToolExecutor } from '../../src/services/ToolExecutor.js';
import { ClickTool } from '../../src/tools/ClickTool';

const MOCK_PAGE_ID = 'page-1';
const MOCK_BROWSER_ID = 'browser-1';
const INVALID_PAGE_ID = 'invalid-page';
const TEST_SELECTOR = '#button';
const CONTENT_TYPE_TEXT = 'text';

function createMockLocator(): Partial<Locator> {
  return {
    click: vi.fn().mockResolvedValue(undefined),
  };
}

function createMockPage(): Partial<Page> {
  return {};
}

function createMockPageEntry(): Partial<PageEntry> {
  return {
    id: MOCK_PAGE_ID,
    page: createMockPage() as Page,
    browserId: MOCK_BROWSER_ID,
  };
}

describe('ClickTool', () => {
  let mockPageRegistry: Partial<IPageRegistry>;
  let mockBrowserService: Partial<IBrowserService>;
  let mockElementLocator: Partial<IElementLocatorService>;
  let tool: ClickTool;

  beforeEach(() => {
    mockPageRegistry = {
      get: vi.fn().mockReturnValue(createMockPageEntry()),
    };

    mockBrowserService = {};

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
    } as unknown as ToolExecutor;

    mockElementLocator = {
      locate: vi.fn().mockResolvedValue(createMockLocator()),
    };

    tool = new ClickTool(
      mockPageRegistry as IPageRegistry,
      mockBrowserService as IBrowserService,
      mockToolExecutor,
      mockElementLocator as IElementLocatorService,
    );
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe(ClickTool.TOOL_NAME);
    expect(definition.description).toBeDefined();
    expect(definition.inputSchema).toBeDefined();
  });

  it('should execute successfully', async () => {
    const result = await tool.execute({
      pageId: MOCK_PAGE_ID,
      selector: TEST_SELECTOR,
    });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe(CONTENT_TYPE_TEXT);
    expect(result.isError).toBeFalsy();
    expect(mockPageRegistry.get).toHaveBeenCalledWith(MOCK_PAGE_ID);
    expect(mockElementLocator.locate).toHaveBeenCalled();
  });

  it('should handle errors gracefully', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(undefined);

    const result = await tool.execute({
      pageId: INVALID_PAGE_ID,
      selector: TEST_SELECTOR,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].type).toBe(CONTENT_TYPE_TEXT);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain(INVALID_PAGE_ID);
  });

  it('should return ranked candidates when element lookup fails', async () => {
    const mockPage = {
      evaluate: vi.fn().mockResolvedValue({
        totalCandidates: 1,
        candidates: [
          {
            score: 105,
            reasons: ['role match', 'exact accessible name match'],
            candidate: { tagName: 'button', accessibleName: 'New App' },
          },
        ],
      }),
    } as unknown as Page;
    mockPageRegistry.get = vi.fn().mockReturnValue({
      id: MOCK_PAGE_ID,
      page: mockPage,
      browserId: MOCK_BROWSER_ID,
    });
    mockElementLocator.locate = vi.fn().mockRejectedValue(new Error('Element not found: role="button"'));

    const result = await tool.execute({
      pageId: MOCK_PAGE_ID,
      role: 'button',
      name: 'New App',
    });

    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text);
    expect(payload.error).toContain('Element not found');
    expect(payload.candidates[0].candidate.accessibleName).toBe('New App');
  });
});
