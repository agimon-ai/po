import path from 'node:path';

import type { Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeToolFs } from '../../src/container/index.js';
import type { IBrowserService } from '../../src/services/BrowserService.js';
import type { ExtensionTaskQueue } from '../../src/services/ExtensionTaskQueue.js';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry.js';
import type { ToolExecutor } from '../../src/services/ToolExecutor.js';
import { PdfTool } from '../../src/tools/PdfTool.js';

function createMockPage(): Page {
  return { pdf: vi.fn().mockResolvedValue(Buffer.from('')) } as unknown as Page;
}

function createPageEntry(mode: 'playwright' | 'extension'): PageEntry {
  return {
    id: 'page-1',
    mode,
    page: mode === 'playwright' ? createMockPage() : undefined,
    browserId: 'browser-1',
    url: 'https://example.com',
    title: 'Example',
    createdAt: new Date(),
    lastAccessedAt: new Date(),
  } as unknown as PageEntry;
}

describe('PdfTool', () => {
  let mockPageRegistry: IPageRegistry;
  let mockToolExecutor: ToolExecutor;
  let mockExtensionTaskQueue: ExtensionTaskQueue;
  let tool: PdfTool;

  beforeEach(() => {
    mockPageRegistry = { get: vi.fn().mockReturnValue(createPageEntry('playwright')) } as unknown as IPageRegistry;
    mockToolExecutor = {
      execute: vi
        .fn()
        .mockImplementation(
          (
            _toolName: string,
            _pageId: string,
            _args: Record<string, unknown>,
            playwrightExecutor: () => Promise<unknown>,
          ) => playwrightExecutor(),
        ),
    } as unknown as ToolExecutor;
    mockExtensionTaskQueue = {
      queueTask: vi.fn(),
    } as unknown as ExtensionTaskQueue;

    tool = new PdfTool(
      mockPageRegistry,
      {} as IBrowserService,
      mockToolExecutor,
      mockExtensionTaskQueue,
      path,
      nodeToolFs(),
    );
  });

  it('should execute in playwright mode', async () => {
    const result = await tool.execute({ pageId: 'page-1' });

    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.type).toBe('text');
    expect(vi.mocked(mockToolExecutor.execute)).toHaveBeenCalled();
  });

  it('should save extension-generated PDF data to a temp file', async () => {
    vi.mocked(mockPageRegistry.get).mockReturnValue(createPageEntry('extension'));
    vi.mocked(mockExtensionTaskQueue.queueTask).mockResolvedValue({
      taskId: 'task-1',
      success: true,
      result: {
        content: [{ type: 'text', text: JSON.stringify({ pdfBase64: Buffer.from('pdf').toString('base64') }) }],
      },
    });

    const result = await tool.execute({ pageId: 'page-1', filename: 'report' });

    expect(result.isError).toBeFalsy();
    expect(result.content[0]?.type).toBe('text');
    expect((result.content[0] as { text: string }).text).toContain('report.pdf');
    expect(mockExtensionTaskQueue.queueTask).toHaveBeenCalledWith(
      'browser_pdf',
      expect.objectContaining({ pageId: 'page-1', filename: 'report' }),
      undefined,
      'browser-1',
    );
  });
});
