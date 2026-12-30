/**
 * ListNetworkRequestsTool Tests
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
import type { IPageMonitorService, NetworkRequestEntry } from '../../src/services/PageMonitorService';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ToolExecutor } from '../../src/services/ToolExecutor.js';
import { ListNetworkRequestsTool } from '../../src/tools/ListNetworkRequestsTool';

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

function createMockNetworkRequests(): NetworkRequestEntry[] {
  return [
    {
      id: 'req-1',
      url: 'https://example.com/api/data',
      method: 'GET',
      resourceType: 'xhr',
      headers: { 'Content-Type': 'application/json' },
      timestamp: new Date(),
      response: { status: 200, statusText: 'OK', headers: {}, timing: 100 },
    },
    {
      id: 'req-2',
      url: 'https://example.com/styles.css',
      method: 'GET',
      resourceType: 'stylesheet',
      headers: {},
      timestamp: new Date(),
      response: { status: 200, statusText: 'OK', headers: {}, timing: 50 },
    },
  ];
}

describe('ListNetworkRequestsTool', () => {
  let mockPageRegistry: IPageRegistry;
  let mockBrowserService: Partial<IBrowserService>;
  let mockPageMonitor: IPageMonitorService;
  let tool: ListNetworkRequestsTool;

  beforeEach(() => {
    mockPageRegistry = {
      get: vi.fn().mockReturnValue(createMockPageEntry('page-1')),
    } as unknown as IPageRegistry;

    mockBrowserService = {
      getBrowser: vi.fn().mockReturnValue(undefined),
    } as unknown as IBrowserService;

    mockPageMonitor = {
      getNetworkRequests: vi.fn().mockReturnValue(createMockNetworkRequests()),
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

    tool = new ListNetworkRequestsTool(
      mockPageRegistry,
      mockBrowserService as IBrowserService,
      mockToolExecutor,
      mockPageMonitor,
    );
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe('browser_list_network_requests');
    expect(definition.description).toContain('Lists all network requests');
    expect(definition.inputSchema).toBeDefined();
    expect(definition.inputSchema.required).toContain('pageId');
  });

  it('should execute successfully and return network requests', async () => {
    const result = await tool.execute({ pageId: 'session-1' });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe('text');
    expect(result.isError).toBeFalsy();
    expect(mockPageMonitor.getNetworkRequests).toHaveBeenCalledWith('page-1');

    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.requestCount).toBe(2);
    expect(data.requests).toHaveLength(2);
  });

  it('should filter by resource type', async () => {
    const result = await tool.execute({
      pageId: 'page-1',
      resourceType: 'xhr',
    });

    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.requestCount).toBe(1);
    expect(data.requests[0].resourceType).toBe('xhr');
  });

  it('declares the opt-in response body capture with a bounded size and no required fields', () => {
    const { inputSchema } = tool.getDefinition();
    const properties = inputSchema.properties as Record<
      string,
      { type?: string; minimum?: number; maximum?: number; pattern?: string }
    >;

    expect(properties.captureResponseBodies?.type).toBe('boolean');
    expect(properties.maxResponseBodyBytes).toMatchObject({ type: 'integer', minimum: 1, maximum: 1024 * 1024 });
    expect(inputSchema.required).not.toContain('captureResponseBodies');
    expect(inputSchema.required).not.toContain('maxResponseBodyBytes');
    expect(inputSchema.required).not.toContain('captureId');
    expect(properties.captureId).toMatchObject({ type: 'string', pattern: '^[A-Za-z0-9_-]{8,64}$' });
    expect(properties.replayable?.type).toBe('boolean');
    expect(inputSchema.required).not.toContain('replayable');
  });

  it.each([
    { captureResponseBodies: true, urlPattern: '/v3/' },
    { captureResponseBodies: false },
    { maxResponseBodyBytes: 1024 },
    { captureResponseBodies: false, captureId: 'run-a-capture-1' },
    { captureResponseBodies: true, urlPattern: '/v4/', replayable: true },
  ])('refuses response body capture outside extension mode: %j', async (options) => {
    const result = await tool.execute({ pageId: 'page-1', ...options });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('extension mode');
    expect(mockPageMonitor.getNetworkRequests).not.toHaveBeenCalled();
  });

  it('should handle session not found error', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(undefined);

    const result = await tool.execute({ pageId: 'invalid-page' });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('not found');
  });
});
