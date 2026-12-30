/**
 * StartTraceTool Tests
 *
 * TESTING PATTERNS:
 * - Test tool metadata (name, description, schema)
 * - Test successful execution with valid inputs
 * - Test error handling with invalid inputs
 * - Mock services when testing tools
 */

import type { BrowserContext, Page, Tracing } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IBrowserService } from '../../src/services/BrowserService';
import type { ExtensionToolDelegator } from '../../src/services/ExtensionToolDelegator';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import { ToolExecutor } from '../../src/services/ToolExecutor';
import { StartTraceTool } from '../../src/tools/StartTraceTool';

function createMockTracing(): Tracing {
  return {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
  } as unknown as Tracing;
}

function createMockContext(): BrowserContext {
  return {
    tracing: createMockTracing(),
  } as unknown as BrowserContext;
}

function createMockPage(): Page {
  return {} as unknown as Page;
}

function createMockPageEntry(id: string): PageEntry {
  return {
    id,
    page: createMockPage(),
    context: createMockContext(),
    url: 'https://example.com',
    title: 'Example Page',
    browserId: 'browser-1',
    createdAt: new Date(),
  } as unknown as PageEntry;
}

describe('StartTraceTool', () => {
  let mockPageRegistry: IPageRegistry;
  let mockBrowserService: Partial<IBrowserService>;
  let tool: StartTraceTool;

  beforeEach(() => {
    mockPageRegistry = {
      get: vi.fn().mockReturnValue(createMockPageEntry('page-1')),
    } as unknown as IPageRegistry;

    mockBrowserService = {
      getBrowser: vi.fn().mockReturnValue(undefined),
    };

    tool = new StartTraceTool(
      mockPageRegistry,
      mockBrowserService as IBrowserService,
      new ToolExecutor(
        mockPageRegistry,
        mockBrowserService as IBrowserService,
        {} as unknown as ExtensionToolDelegator,
        {} as never,
      ),
    );
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe('browser_start_trace');
    expect(definition.description).toContain('Starts Playwright performance tracing');
    expect(definition.inputSchema).toBeDefined();
    expect(definition.inputSchema.required).toContain('pageId');
  });

  it('should execute successfully and start tracing', async () => {
    const result = await tool.execute({ pageId: 'session-1' });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe('text');
    expect(result.isError).toBeFalsy();

    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.success).toBe(true);
    expect(data.message).toBe('Tracing started');
  });

  it('should pass tracing options correctly', async () => {
    const pageEntry = createMockPageEntry('page-1');
    mockPageRegistry.get = vi.fn().mockReturnValue(pageEntry);

    await tool.execute({
      pageId: 'page-1',
      name: 'my-trace',
      screenshots: false,
      snapshots: true,
      sources: true,
    });

    expect(pageEntry.context!.tracing.start).toHaveBeenCalledWith({
      name: 'my-trace',
      screenshots: false,
      snapshots: true,
      sources: true,
    });
  });

  it('should handle session not found error', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(undefined);

    const result = await tool.execute({ pageId: 'invalid-page' });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('not found');
  });
});
