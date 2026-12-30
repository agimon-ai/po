/**
 * GetNetworkRequestTool Tests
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
import { GetNetworkRequestTool } from '../../src/tools/GetNetworkRequestTool';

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

function createMockNetworkRequest(): NetworkRequestEntry {
  return {
    id: 'req-1',
    url: 'https://example.com/api/data',
    method: 'POST',
    resourceType: 'xhr',
    headers: { 'Content-Type': 'application/json' },
    postData: '{"key": "value"}',
    timestamp: new Date(),
    response: { status: 200, statusText: 'OK', headers: { 'X-Custom': 'header' }, timing: 150 },
  };
}

describe('GetNetworkRequestTool', () => {
  let mockPageRegistry: IPageRegistry;
  let mockBrowserService: Partial<IBrowserService>;
  let mockPageMonitor: IPageMonitorService;
  let tool: GetNetworkRequestTool;

  beforeEach(() => {
    mockPageRegistry = {
      get: vi.fn().mockReturnValue(createMockPageEntry('page-1')),
    } as unknown as IPageRegistry;

    mockBrowserService = {
      getBrowser: vi.fn().mockReturnValue(undefined),
    } as unknown as IBrowserService;

    mockPageMonitor = {
      getNetworkRequest: vi.fn().mockReturnValue(createMockNetworkRequest()),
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

    tool = new GetNetworkRequestTool(
      mockPageRegistry,
      mockBrowserService as IBrowserService,
      mockToolExecutor,
      mockPageMonitor,
    );
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe('browser_get_network_request');
    expect(definition.description).toContain('Retrieves detailed information');
    expect(definition.inputSchema).toBeDefined();
    expect(definition.inputSchema.required).toBeDefined();
    expect(definition.inputSchema.required).toContain('requestId');
  });

  it('should execute successfully and return request details', async () => {
    const result = await tool.execute({
      pageId: 'page-1',
      requestId: 'req-1',
    });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe('text');
    expect(result.isError).toBeFalsy();
    expect(mockPageMonitor.getNetworkRequest).toHaveBeenCalledWith('page-1', 'req-1');

    const data = JSON.parse(result.content.filter((item) => item.type === 'text')[0].text as string);
    expect(data.id).toBe('req-1');
    expect(data.method).toBe('POST');
    expect(data.postData).toBe('{"key": "value"}');
    expect(data.response.status).toBe(200);
  });

  it('declares an optional response body flag next to the required request id', () => {
    const { inputSchema } = tool.getDefinition();
    const properties = inputSchema.properties as Record<string, { type?: string }>;

    expect(properties.includeResponseBody?.type).toBe('boolean');
    expect(inputSchema.required).toContain('requestId');
    expect(inputSchema.required).not.toContain('includeResponseBody');
  });

  it('refuses a response body outside extension mode and does not read the request', async () => {
    const result = await tool.execute({ pageId: 'page-1', requestId: 'req-1', includeResponseBody: true });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('extension mode');
    expect(mockPageMonitor.getNetworkRequest).not.toHaveBeenCalled();
  });

  it('still returns the request when no body is asked for', async () => {
    const result = await tool.execute({ pageId: 'page-1', requestId: 'req-1', includeResponseBody: false });

    expect(result.isError).toBeFalsy();
    expect(mockPageMonitor.getNetworkRequest).toHaveBeenCalledWith('page-1', 'req-1');
  });

  it('should handle request not found error', async () => {
    mockPageMonitor.getNetworkRequest = vi.fn().mockReturnValue(undefined);

    const result = await tool.execute({
      pageId: 'page-1',
      requestId: 'invalid-req',
    });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('not found');
  });

  it('should handle session not found error', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(undefined);

    const result = await tool.execute({
      pageId: 'invalid-page',
      requestId: 'req-1',
    });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('not found');
  });
});
