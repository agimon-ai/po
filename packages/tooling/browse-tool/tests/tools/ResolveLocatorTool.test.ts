import type { Frame, Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IBrowserService } from '../../src/services/BrowserService';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ToolExecutor } from '../../src/services/ToolExecutor.js';
import { ResolveLocatorTool } from '../../src/tools/ResolveLocatorTool';

function createMockPage(): Page {
  return {
    evaluate: vi.fn().mockResolvedValue({
      totalCandidates: 2,
      candidates: [
        {
          score: 105,
          reasons: ['role match', 'exact accessible name match', 'visible', 'enabled'],
          candidate: { tagName: 'button', role: 'button', accessibleName: 'New App' },
        },
      ],
    }),
  } as unknown as Page;
}

function createMockFrame(): Frame {
  return {
    evaluate: vi.fn().mockResolvedValue({
      totalCandidates: 1,
      candidates: [
        {
          score: 65,
          reasons: ['label match', 'visible'],
          candidate: { tagName: 'input', role: 'textbox', accessibleName: 'Email' },
        },
      ],
    }),
  } as unknown as Frame;
}

function createMockPageEntry(page?: Page): PageEntry {
  return {
    id: 'page-1',
    page: page ?? createMockPage(),
    browserId: 'browser-1',
  } as unknown as PageEntry;
}

describe('ResolveLocatorTool', () => {
  let mockPageRegistry: IPageRegistry;
  let mockBrowserService: Partial<IBrowserService>;
  let tool: ResolveLocatorTool;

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

    tool = new ResolveLocatorTool(mockPageRegistry, mockBrowserService as IBrowserService, mockToolExecutor);
  });

  it('should expose resolve metadata', () => {
    const definition = tool.getDefinition();

    expect(definition.name).toBe('browser_resolve_locator');
    expect(definition.description).toContain('ranked locator candidates');
  });

  it('should return ranked candidates', async () => {
    const result = await tool.execute({
      pageId: 'page-1',
      role: 'button',
      name: 'New App',
      limit: 3,
    });

    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text);
    expect(payload.totalCandidates).toBe(2);
    expect(payload.candidates[0].score).toBe(105);
    expect(payload.candidates[0].candidate.accessibleName).toBe('New App');
  });

  it('should resolve inside a frame when frame selector is provided', async () => {
    const frame = createMockFrame();
    const pageWithFrame = {
      locator: vi.fn().mockReturnValue({
        first: vi.fn().mockReturnValue({
          elementHandle: vi.fn().mockResolvedValue({
            contentFrame: vi.fn().mockResolvedValue(frame),
          }),
        }),
      }),
    } as unknown as Page;
    mockPageRegistry.get = vi.fn().mockReturnValue(createMockPageEntry(pageWithFrame));

    const result = await tool.execute({
      pageId: 'page-1',
      frame: 'iframe',
      label: 'Email',
    });

    expect(result.isError).toBeFalsy();
    const payload = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text);
    expect(payload.candidates[0].candidate.accessibleName).toBe('Email');
  });
});
