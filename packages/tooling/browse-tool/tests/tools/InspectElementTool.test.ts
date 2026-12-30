import type { Locator, Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IBrowserService } from '../../src/services/BrowserService';
import type { IElementLocatorService } from '../../src/services/ElementLocatorService';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ToolExecutor } from '../../src/services/ToolExecutor.js';
import { InspectElementTool } from '../../src/tools/InspectElementTool';

function createMockPage(): Page {
  return {} as unknown as Page;
}

function createMockPageEntry(): PageEntry {
  return {
    id: 'page-1',
    page: createMockPage(),
    browserId: 'browser-1',
  } as unknown as PageEntry;
}

function createMatchingLocator(): Locator {
  return {
    count: vi.fn().mockResolvedValue(1),
    first: vi.fn().mockReturnValue({
      isVisible: vi.fn().mockResolvedValue(true),
      isEnabled: vi.fn().mockResolvedValue(true),
      boundingBox: vi.fn().mockResolvedValue({ x: 10, y: 20, width: 30, height: 40 }),
      evaluate: vi.fn().mockResolvedValue({
        tagName: 'button',
        id: 'new-app-btn',
        className: 'primary',
        role: 'button',
        accessibleName: 'New App',
        label: null,
        placeholder: null,
        testId: 'new-app',
        textContent: 'New App',
        value: null,
      }),
    }),
  } as unknown as Locator;
}

function createMissingLocator(): Locator {
  return {
    count: vi.fn().mockResolvedValue(0),
    first: vi.fn(),
  } as unknown as Locator;
}

describe('InspectElementTool', () => {
  let mockPageRegistry: IPageRegistry;
  let mockBrowserService: Partial<IBrowserService>;
  let mockElementLocator: IElementLocatorService;
  let tool: InspectElementTool;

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

    mockElementLocator = {
      locateAll: vi.fn().mockResolvedValue(createMatchingLocator()),
    } as unknown as IElementLocatorService;

    tool = new InspectElementTool(
      mockPageRegistry,
      mockBrowserService as IBrowserService,
      mockToolExecutor,
      mockElementLocator,
    );
  });

  it('should expose inspect metadata', () => {
    const definition = tool.getDefinition();

    expect(definition.name).toBe('browser_inspect_element');
    expect(definition.description).toContain('structured metadata');
    expect(definition.inputSchema).toBeDefined();
  });

  it('should return structured inspection details for a matching element', async () => {
    const result = await tool.execute({
      pageId: 'page-1',
      role: 'button',
      name: 'New App',
    });

    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text);
    expect(payload.matched).toBe(true);
    expect(payload.matchCount).toBe(1);
    expect(payload.element.role).toBe('button');
    expect(payload.element.accessibleName).toBe('New App');
  });

  it('should return a non-error unmatched payload when no element is found', async () => {
    vi.mocked(mockElementLocator.locateAll).mockResolvedValue(createMissingLocator());

    const result = await tool.execute({
      pageId: 'page-1',
      selector: '#missing',
    });

    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text);
    expect(payload.matched).toBe(false);
    expect(payload.matchCount).toBe(0);
    expect(payload.element).toBeNull();
  });
});
