import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IBrowserService } from '../../src/services/BrowserService';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ToolExecutor } from '../../src/services/ToolExecutor';
import { StartRecordingTool } from '../../src/tools/StartRecordingTool';

const MOCK_PAGE_ID = 'page-1';
const MOCK_BROWSER_ID = 'browser-extension-1';

function createPageEntry(mode: PageEntry['mode'] = 'extension'): PageEntry {
  return {
    id: MOCK_PAGE_ID,
    mode,
    browserId: MOCK_BROWSER_ID,
    url: 'https://example.com',
    title: 'Example',
    createdAt: new Date(),
    lastAccessedAt: new Date(),
  };
}

describe('StartRecordingTool', () => {
  let mockPageRegistry: Partial<IPageRegistry>;
  let mockBrowserService: Partial<IBrowserService>;
  let mockToolExecutor: Partial<ToolExecutor>;
  let tool: StartRecordingTool;

  beforeEach(() => {
    mockPageRegistry = {
      get: vi.fn().mockReturnValue(createPageEntry()),
    };
    mockBrowserService = {
      startPageRecording: vi.fn().mockResolvedValue({ outputPath: '/tmp/recording.webm' }),
    };
    mockToolExecutor = {
      execute: vi.fn(),
    };

    tool = new StartRecordingTool(
      mockPageRegistry as IPageRegistry,
      mockBrowserService as IBrowserService,
      mockToolExecutor as ToolExecutor,
      path,
    );
  });

  it('should start recording for an extension page', async () => {
    const result = await tool.execute({ pageId: MOCK_PAGE_ID, path: '/tmp/recording.webm' });

    expect(mockBrowserService.startPageRecording).toHaveBeenCalledWith(
      MOCK_BROWSER_ID,
      MOCK_PAGE_ID,
      '/tmp/recording.webm',
    );
    expect(result.isError).toBeFalsy();
  });

  it('should reject non-webm output paths', async () => {
    const result = await tool.execute({ pageId: MOCK_PAGE_ID, path: '/tmp/recording.mp4' });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('.webm');
  });

  it('should reject playwright pages', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(createPageEntry('playwright'));

    const result = await tool.execute({ pageId: MOCK_PAGE_ID });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('cannot use extension recording');
  });
});
