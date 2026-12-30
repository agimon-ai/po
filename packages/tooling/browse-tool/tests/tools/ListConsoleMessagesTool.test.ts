/**
 * ListConsoleMessagesTool Tests
 *
 * TESTING PATTERNS:
 * - Test tool metadata (name, description, schema)
 * - Test successful execution with valid inputs
 * - Test error handling with invalid inputs
 * - Mock services when testing tools
 */

import type { Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IBrowserService } from '../../src/services/BrowserService';
import type { ConsoleMessageEntry, IPageMonitorService } from '../../src/services/PageMonitorService';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ToolExecutor } from '../../src/services/ToolExecutor.js';
import {
  CONSOLE_MESSAGE_TYPES,
  ListConsoleMessagesTool,
  ListConsoleMessagesToolInputSchema,
} from '../../src/tools/ListConsoleMessagesTool';

function createMockPage(): Page {
  return {} as unknown as Page;
}

function createMockPageEntry(id: string): PageEntry {
  return {
    id,
    page: createMockPage(),
    url: 'https://example.com',
    title: 'Example Page',
    browserId: 'browser-1',
    createdAt: new Date(),
  } as unknown as PageEntry;
}

function createMockConsoleMessages(): ConsoleMessageEntry[] {
  return [
    {
      id: 'msg-1',
      type: 'log',
      text: 'Hello, world!',
      timestamp: new Date(),
    },
    {
      id: 'msg-2',
      type: 'error',
      text: 'An error occurred',
      location: { url: 'https://example.com/app.js', lineNumber: 42, columnNumber: 10 },
      timestamp: new Date(),
    },
    {
      id: 'msg-3',
      type: 'warning',
      text: 'Deprecation warning',
      timestamp: new Date(),
    },
  ];
}

describe('ListConsoleMessagesTool', () => {
  let mockPageRegistry: IPageRegistry;
  let mockBrowserService: Partial<IBrowserService>;
  let mockPageMonitor: IPageMonitorService;
  let tool: ListConsoleMessagesTool;

  beforeEach(() => {
    mockPageRegistry = {
      get: vi.fn().mockReturnValue(createMockPageEntry('page-1')),
    } as unknown as IPageRegistry;

    mockBrowserService = {
      getBrowser: vi.fn().mockReturnValue(undefined),
    } as unknown as IBrowserService;

    mockPageMonitor = {
      getConsoleMessages: vi.fn().mockReturnValue(createMockConsoleMessages()),
    } as unknown as IPageMonitorService;

    const mockToolExecutor = {
      execute: vi
        .fn()
        .mockImplementation(
          (
            _toolName: string,
            _pageId: string,
            _args: Record<string, unknown>,
            playwrightExecutor: () => Promise<any>,
          ) => playwrightExecutor(),
        ),
    } as unknown as ToolExecutor;

    tool = new ListConsoleMessagesTool(
      mockPageRegistry,
      mockBrowserService as IBrowserService,
      mockToolExecutor,
      mockPageMonitor,
    );
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe('browser_list_console_messages');
    expect(definition.description).toContain('Omit type to return all messages');
    expect(definition.inputSchema).toBeDefined();
    expect(definition.inputSchema.required).toContain('pageId');
  });

  it.each(CONSOLE_MESSAGE_TYPES)('accepts the supported console type %s', (type) => {
    expect(ListConsoleMessagesToolInputSchema.safeParse({ pageId: 'page-1', type }).success).toBe(true);
  });

  it('rejects unsupported console types', () => {
    const result = ListConsoleMessagesToolInputSchema.safeParse({ pageId: 'page-1', type: 'all' });

    expect(result.success).toBe(false);
  });

  it('should execute successfully and return console messages', async () => {
    const result = await tool.execute({ pageId: 'session-1' });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe('text');
    expect(result.isError).toBeFalsy();
    expect(mockPageMonitor.getConsoleMessages).toHaveBeenCalledWith('page-1', undefined);

    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.messageCount).toBe(3);
    expect(data.messages).toHaveLength(3);
  });

  it('should filter by message type', async () => {
    mockPageMonitor.getConsoleMessages = vi.fn().mockReturnValue([createMockConsoleMessages()[1]]);

    const result = await tool.execute({
      pageId: 'page-1',
      type: 'error',
    });

    expect(mockPageMonitor.getConsoleMessages).toHaveBeenCalledWith('page-1', 'error');
    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.messageCount).toBe(1);
    expect(data.messages[0].type).toBe('error');
  });

  it('should handle session not found error', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(undefined);

    const result = await tool.execute({ pageId: 'invalid-page' });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('not found');
  });
});
