/**
 * FillTool Tests
 */

import type { Locator, Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IBrowserService } from '../../src/services/BrowserService';
import type { IElementLocatorService } from '../../src/services/ElementLocatorService';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ToolExecutor } from '../../src/services/ToolExecutor.js';
import { FillTool } from '../../src/tools/FillTool';

function createMockLocator(): Locator {
  return { fill: vi.fn().mockResolvedValue(undefined) } as unknown as Locator;
}

function createMockPage(): Page {
  return {} as unknown as Page;
}

function createMockPageEntry(): PageEntry {
  return { id: 'page-1', page: createMockPage() } as unknown as PageEntry;
}

describe('FillTool', () => {
  let mockPageRegistry: IPageRegistry;
  let mockBrowserService: Partial<IBrowserService>;
  let mockElementLocator: IElementLocatorService;
  let tool: FillTool;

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
      locate: vi.fn().mockResolvedValue(createMockLocator()),
    } as unknown as IElementLocatorService;
    tool = new FillTool(
      mockPageRegistry as IPageRegistry,
      mockBrowserService as IBrowserService,
      mockToolExecutor,
      mockElementLocator as IElementLocatorService,
    );
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe('browser_fill');
    expect(definition.description).toContain('Fills');
    expect(definition.inputSchema).toBeDefined();
  });

  it('should execute successfully', async () => {
    const result = await tool.execute({ pageId: 'page-1', selector: '#input', value: 'test' });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe('text');
    expect(result.isError).toBeFalsy();
  });

  it('rejects secret templates on unbound CLI, daemon, extension and VM paths before dispatch', async () => {
    for (const value of ['${secrets.PASSWORD}', '{{ secrets.PASSWORD }}', 'prefix-${ secrets.PASSWORD }']) {
      const result = await tool.execute({ pageId: 'page-1', selector: '#input', value });
      expect(result.isError).toBe(true);
      expect(mockElementLocator.locate).not.toHaveBeenCalled();
      expect(mockPageRegistry.get).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain(value);
    }
  });

  it('should handle errors gracefully', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(undefined);
    const result = await tool.execute({ pageId: 'invalid', selector: '#input', value: 'test' });
    expect(result.isError).toBe(true);
  });

  it('should return ranked candidates when fill cannot find an element', async () => {
    const mockPage = {
      evaluate: vi.fn().mockResolvedValue({
        totalCandidates: 1,
        candidates: [
          {
            score: 90,
            reasons: ['label match', 'visible'],
            candidate: { tagName: 'input', accessibleName: 'Email' },
          },
        ],
      }),
    } as unknown as Page;
    mockPageRegistry.get = vi.fn().mockReturnValue({
      id: 'page-1',
      page: mockPage,
      browserId: 'browser-1',
    } as unknown as PageEntry);
    mockElementLocator.locate = vi.fn().mockRejectedValue(new Error('Element not found: label="Email"'));

    const result = await tool.execute({ pageId: 'page-1', label: 'Email', value: 'test@example.com' });

    expect(result.isError).toBe(true);
    const payload = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text);
    expect(payload.error).toContain('Element not found');
    expect(payload.candidates[0].candidate.accessibleName).toBe('Email');
  });
});
