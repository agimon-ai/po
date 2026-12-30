/**
 * StopTraceTool Tests
 *
 * TESTING PATTERNS:
 * - Test tool metadata (name, description, schema)
 * - Test successful execution with valid inputs
 * - Test error handling with invalid inputs
 * - Mock services when testing tools
 */

import path from 'node:path';

import type { BrowserContext, Page, Tracing } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IBrowserService } from '../../src/services/BrowserService';
import type { ExtensionToolDelegator } from '../../src/services/ExtensionToolDelegator';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import { ToolExecutor } from '../../src/services/ToolExecutor';
import { StopTraceTool } from '../../src/tools/StopTraceTool';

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

describe('StopTraceTool', () => {
  let mockPageRegistry: IPageRegistry;
  let mockBrowserService: Partial<IBrowserService>;
  let tool: StopTraceTool;

  beforeEach(() => {
    mockPageRegistry = {
      get: vi.fn().mockReturnValue(createMockPageEntry('page-1')),
    } as unknown as IPageRegistry;

    mockBrowserService = {
      getBrowser: vi.fn().mockReturnValue(undefined),
    };

    tool = new StopTraceTool(
      mockPageRegistry,
      mockBrowserService as IBrowserService,
      new ToolExecutor(
        mockPageRegistry,
        mockBrowserService as IBrowserService,
        {} as unknown as ExtensionToolDelegator,
        {} as never,
      ),
      path,
    );
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe('browser_stop_trace');
    expect(definition.description).toContain('Stops Playwright performance tracing');
    expect(definition.inputSchema).toBeDefined();
    expect(definition.inputSchema.required).toContain('pageId');
    expect(definition.inputSchema.required).toContain('path');
  });

  it('should execute successfully and stop tracing', async () => {
    const result = await tool.execute({
      pageId: 'page-1',
      path: '/workspace/traces/my-trace.zip',
    });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe('text');
    expect(result.isError).toBeFalsy();

    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.success).toBe(true);
    expect(data.message).toBe('Tracing stopped and saved');
    expect(data.tracePath).toContain('my-trace.zip');
  });

  it('should require .zip extension for path', async () => {
    const result = await tool.execute({
      pageId: 'page-1',
      path: '/workspace/traces/my-trace.txt',
    });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('.zip extension');
  });

  it('should handle session not found error', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(undefined);

    const result = await tool.execute({
      pageId: 'invalid-page',
      path: '/workspace/traces/trace.zip',
    });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('not found');
  });
});
