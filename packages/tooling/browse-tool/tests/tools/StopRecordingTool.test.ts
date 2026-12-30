import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { IBrowserService } from '../../src/services/BrowserService';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import type { ToolExecutor } from '../../src/services/ToolExecutor';
import { StopRecordingTool } from '../../src/tools/StopRecordingTool';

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

describe('StopRecordingTool', () => {
  let mockPageRegistry: Partial<IPageRegistry>;
  let mockBrowserService: Partial<IBrowserService>;
  let mockToolExecutor: Partial<ToolExecutor>;
  let tool: StopRecordingTool;

  beforeEach(() => {
    mockPageRegistry = {
      get: vi.fn().mockReturnValue(createPageEntry()),
    };
    mockBrowserService = {
      stopPageRecording: vi.fn().mockResolvedValue({
        outputPath: '/tmp/recording.webm',
        fileSizeBytes: 1234,
        videoBase64: 'dmVyeS1iaWc=',
      }),
    };
    mockToolExecutor = {
      execute: vi.fn(),
    };

    tool = new StopRecordingTool(
      mockPageRegistry as IPageRegistry,
      mockBrowserService as IBrowserService,
      mockToolExecutor as ToolExecutor,
    );
  });

  it('should stop recording for an extension page', async () => {
    const result = await tool.execute({ pageId: MOCK_PAGE_ID, includeBase64: true });

    expect(mockBrowserService.stopPageRecording).toHaveBeenCalledWith(MOCK_BROWSER_ID, MOCK_PAGE_ID, {
      includeBase64: true,
    });
    expect(result.isError).toBeFalsy();
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('/tmp/recording.webm');
  });

  it('should reject playwright pages', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(createPageEntry('playwright'));

    const result = await tool.execute({ pageId: MOCK_PAGE_ID });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('cannot use extension recording');
  });
});
