import path from 'node:path';

import type { Browser, BrowserContext, Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeToolFs } from '../../src/container/index.js';
import type { IBrowserService } from '../../src/services/BrowserService.js';
import type { ICodeSnippetService } from '../../src/services/CodeSnippetService.js';
import type { IExtensionPageProxy } from '../../src/services/ExtensionPageProxy.js';
import type { ExtensionTaskQueue } from '../../src/services/ExtensionTaskQueue.js';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry.js';
import type { ToolExecutor } from '../../src/services/ToolExecutor.js';
import { RunCodeTool } from '../../src/tools/RunCodeTool.js';

function createPlaywrightEntry(): PageEntry {
  return {
    id: 'page-1',
    mode: 'playwright',
    page: {
      goto: vi.fn().mockResolvedValue(undefined),
      title: vi.fn().mockResolvedValue('Test Page'),
    } as unknown as Page,
    context: {} as BrowserContext,
    browser: {} as Browser,
    browserId: 'browser-1',
    url: 'https://example.com',
    title: 'Example Page',
    createdAt: new Date(),
    lastAccessedAt: new Date(),
  } as unknown as PageEntry;
}

function createExtensionEntry(): PageEntry {
  return {
    id: 'page-1',
    mode: 'extension',
    browserId: 'browser-1',
    url: 'https://example.com',
    title: 'Example Page',
    createdAt: new Date(),
    lastAccessedAt: new Date(),
  } as unknown as PageEntry;
}

// The tool builds a proxy per call to isolate concurrent agents, so the test
// intercepts construction instead of injecting an instance.
const extensionProxyInstance = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock('../../src/services/ExtensionPageProxy.js', () => ({
  ExtensionPageProxy: vi.fn(function ExtensionPageProxyMock() {
    return extensionProxyInstance;
  }),
}));

describe('RunCodeTool', () => {
  let mockPageRegistry: IPageRegistry;
  let mockBrowserService: IBrowserService;
  let mockExtensionPageProxy: IExtensionPageProxy;
  let mockSnippetService: ICodeSnippetService;
  let tool: RunCodeTool;

  beforeEach(() => {
    mockPageRegistry = {
      get: vi.fn().mockReturnValue(createPlaywrightEntry()),
    } as unknown as IPageRegistry;
    mockBrowserService = {
      getBrowser: vi.fn().mockReturnValue({ mode: 'extension' }),
    } as unknown as IBrowserService;
    for (const key of Object.keys(extensionProxyInstance)) {
      delete extensionProxyInstance[key];
    }
    Object.assign(extensionProxyInstance, {
      setTarget: vi.fn(),
      context: vi.fn().mockReturnValue({ clearCookies: vi.fn() }),
      title: vi.fn().mockResolvedValue('Proxy Page'),
    });
    mockExtensionPageProxy = extensionProxyInstance as unknown as IExtensionPageProxy;
    mockSnippetService = {
      getDirectory: vi.fn().mockReturnValue('/tmp/snippets'),
      listSnippets: vi.fn().mockResolvedValue([]),
      loadSnippet: vi.fn(),
      saveSnippet: vi.fn(),
    };

    tool = new RunCodeTool(
      mockPageRegistry,
      mockBrowserService,
      {} as ToolExecutor,
      {} as ExtensionTaskQueue,
      mockSnippetService,
      path,
      nodeToolFs(),
    );
  });

  it('should execute code in playwright mode', async () => {
    const result = await tool.execute({
      pageId: 'page-1',
      code: 'return "hello world";',
    });

    expect(result.isError).toBeFalsy();
    expect(JSON.parse((result.content[0] as { text: string }).text).result).toBe('hello world');
  });

  it('should execute async function code with context object', async () => {
    const result = await tool.execute({
      pageId: 'page-1',
      code: 'async ({ page }) => await page.title()',
    });

    expect(result.isError).toBeFalsy();
    expect(JSON.parse((result.content[0] as { text: string }).text).result).toBe('Test Page');
  });

  it('should execute code against the extension page proxy', async () => {
    vi.mocked(mockPageRegistry.get).mockReturnValue(createExtensionEntry());

    const result = await tool.execute({
      pageId: 'page-1',
      code: 'return await page.title();',
    });

    expect(result.isError).toBeFalsy();
    expect(mockExtensionPageProxy.setTarget).toHaveBeenCalledWith('page-1', 'browser-1');
    expect(JSON.parse((result.content[0] as { text: string }).text).result).toBe('Proxy Page');
  });

  it('should execute async function code against the extension page proxy', async () => {
    vi.mocked(mockPageRegistry.get).mockReturnValue(createExtensionEntry());

    const result = await tool.execute({
      pageId: 'page-1',
      code: 'async ({ page }) => await page.title()',
    });

    expect(result.isError).toBeFalsy();
    expect(mockExtensionPageProxy.setTarget).toHaveBeenCalledWith('page-1', 'browser-1');
    expect(JSON.parse((result.content[0] as { text: string }).text).result).toBe('Proxy Page');
  });

  it('should keep function declarations working in body-style code', async () => {
    const result = await tool.execute({
      pageId: 'page-1',
      code: 'async function getTitle() { return await page.title(); } return await getTitle();',
    });

    expect(result.isError).toBeFalsy();
    expect(JSON.parse((result.content[0] as { text: string }).text).result).toBe('Test Page');
  });

  it('should reject unsupported waitForResponse predicates in extension mode', async () => {
    vi.mocked(mockPageRegistry.get).mockReturnValue(createExtensionEntry());
    vi.mocked(mockExtensionPageProxy).waitForResponse = vi
      .fn()
      .mockRejectedValue(new Error('Extension mode only supports waitForResponse with a string or RegExp target'));

    const result = await tool.execute({
      pageId: 'page-1',
      code: 'await page.waitForResponse(() => true);',
    });

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('string or RegExp');
  });

  it('saves inline code as a snippet when saveAs is provided', async () => {
    vi.mocked(mockSnippetService.saveSnippet).mockResolvedValue({
      name: 'Example Snippet',
      description: 'Saved example',
      snippetPath: 'example-snippet.ts',
    });

    const result = await tool.execute({
      pageId: 'page-1',
      code: 'return "saved";',
      saveAs: {
        name: 'Example Snippet',
        description: 'Saved example',
      },
    });

    expect(result.isError).toBeFalsy();
    expect(mockSnippetService.saveSnippet).toHaveBeenCalledWith({
      name: 'Example Snippet',
      description: 'Saved example',
      code: 'return "saved";',
    });
    expect(JSON.parse((result.content[0] as { text: string }).text).savedSnippet.snippetPath).toBe(
      'example-snippet.ts',
    );
  });

  it('saves async function code as runnable snippet body', async () => {
    vi.mocked(mockSnippetService.saveSnippet).mockResolvedValue({
      name: 'Example Snippet',
      description: 'Saved example',
      snippetPath: 'example-snippet.ts',
    });

    const result = await tool.execute({
      pageId: 'page-1',
      code: 'async ({ page }) => await page.title()',
      saveAs: {
        name: 'Example Snippet',
        description: 'Saved example',
      },
    });

    expect(result.isError).toBeFalsy();
    expect(mockSnippetService.saveSnippet).toHaveBeenCalledWith({
      name: 'Example Snippet',
      description: 'Saved example',
      code: 'return await (async ({ page }) => await page.title()\n)({ page, context, browser });',
    });
  });

  it('executes a saved snippet when snippetPath is provided', async () => {
    vi.mocked(mockSnippetService.loadSnippet).mockResolvedValue({
      name: 'Saved Snippet',
      description: 'Saved example',
      snippetPath: 'saved-snippet.ts',
      run: vi.fn().mockResolvedValue('from snippet'),
    });

    const result = await tool.execute({
      pageId: 'page-1',
      snippetPath: 'saved-snippet.ts',
    });

    expect(result.isError).toBeFalsy();
    expect(mockSnippetService.loadSnippet).toHaveBeenCalledWith('saved-snippet.ts');
    expect(JSON.parse((result.content[0] as { text: string }).text).result).toBe('from snippet');
  });

  it('times out code that never settles', async () => {
    const result = await tool.execute({
      pageId: 'page-1',
      code: 'await new Promise(() => {});',
      timeoutMs: 50,
    });

    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain('timed out after 50ms');
  });

  it('truncates oversized output', async () => {
    const result = await tool.execute({
      pageId: 'page-1',
      code: 'return "x".repeat(20000);',
    });

    const text = (result.content[0] as { text: string }).text;
    expect(result.isError).toBeFalsy();
    expect(text.length).toBeLessThan(10_200);
    expect(text).toContain('[truncated');
  });
});
