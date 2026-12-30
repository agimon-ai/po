import { beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeAsyncContext } from '../../src/container/index';
import type { IBrowserService } from '../../src/services/BrowserService';
import type { ExtensionToolDelegator } from '../../src/services/ExtensionToolDelegator';
import type { IPageRegistry } from '../../src/services/PageRegistry';
import { getRuntimeSuppressionId, suppressCapture } from '../../src/services/SensitiveInputPolicy';
import type { ITelemetryService } from '../../src/services/TelemetryService';
import { ToolExecutor } from '../../src/services/ToolExecutor';
import { bindOwnerAsyncContext, runWithOwner } from '../../src/utils/ownerContext';

bindOwnerAsyncContext(nodeAsyncContext());

describe('ToolExecutor', () => {
  let mockPageRegistry: IPageRegistry;
  let mockBrowserService: IBrowserService;
  let mockDelegator: ExtensionToolDelegator;
  let mockTelemetry: ITelemetryService;
  let toolExecutor: ToolExecutor;

  beforeEach(() => {
    mockPageRegistry = {
      get: vi.fn(),
      register: vi.fn(),
      registerExtensionPage: vi.fn(),
      list: vi.fn(),
      findByOwner: vi.fn().mockReturnValue([]),
      findByBrowser: vi.fn(),
      findByProfile: vi.fn(),
      updateMetadata: vi.fn(),
      remove: vi.fn(),
      touchPage: vi.fn(),
      clear: vi.fn(),
    };

    mockBrowserService = {
      handleLastPageClosed: vi.fn(),
      openExtensionPage: vi.fn(),
      closeExtensionPage: vi.fn(),
      registerExternalBrowser: vi.fn(),
      startPageRecording: vi.fn(),
      stopPageRecording: vi.fn(),
      persistExtensionRecordingArtifact: vi.fn(),
      persistExtensionRecordingChunk: vi.fn(),

      launch: vi.fn(),
      launchWithExtension: vi.fn(),
      newPage: vi.fn(),
      getBrowser: vi.fn(),
      getBrowserByProfile: vi.fn(),
      getDefaultBrowser: vi.fn(),
      getOrCreateDefaultBrowser: vi.fn(),
      setCurrentPage: vi.fn(),
      closeBrowser: vi.fn(),
      closeAll: vi.fn(),
      listBrowsers: vi.fn(),
      listRecentCrashes: vi.fn().mockReturnValue([]),
      touchBrowser: vi.fn(),
      recordBrowserActivity: vi.fn(),
      registerExtensionBrowser: vi.fn(),
      registerExtensionBrowserWithId: vi.fn(),
      ensureExtensionRecordingActive: vi.fn(),
      finalizeExtensionRecording: vi.fn(),
    };

    mockDelegator = {
      executeTool: vi.fn().mockResolvedValue({
        content: [{ type: 'text', text: 'ok' }],
      }),
      getSupportedTools: vi.fn(),
      getNotApplicableTools: vi.fn(),
      isToolSupported: vi.fn(),
      isToolNotApplicable: vi.fn(),
    } as unknown as ExtensionToolDelegator;

    mockTelemetry = {
      getActiveTraceContext: vi.fn().mockReturnValue({}),
      isEnabled: vi.fn().mockReturnValue(true),
      runInSpan: vi.fn(async (_name, _options, callback) => await callback(undefined)),
      log: vi.fn(),
      forceFlush: vi.fn(),
      shutdown: vi.fn(),
    };

    toolExecutor = new ToolExecutor(mockPageRegistry, mockBrowserService, mockDelegator, mockTelemetry);
  });

  it('should delegate page-level extension tools with browserId to ExtensionTaskQueue', async () => {
    vi.mocked(mockPageRegistry.get).mockReturnValue({
      id: 'page-1',
      mode: 'extension',
      browserId: 'browser-1',
      pageIds: new Set(),
      page: undefined,
      context: undefined,
      browser: undefined,
      url: 'about:blank',
      title: 'Extension Tab',
      createdAt: new Date(),
      lastAccessedAt: new Date(),
    } as never);

    const result = await toolExecutor.execute(
      'browser_navigate',
      'page-1',
      { url: 'https://example.com' },
      async () => ({ content: [] }),
    );

    expect(result.isError).toBeFalsy();
    expect(mockBrowserService.ensureExtensionRecordingActive).toHaveBeenCalledWith('browser-1', 'page-1');
    expect(mockDelegator.executeTool).toHaveBeenCalledWith('browser_navigate', {
      pageId: 'page-1',
      browserId: 'browser-1',
      url: 'https://example.com',
    });
  });

  it('should delegate vm browser-level tools as extension-style mode', async () => {
    vi.mocked(mockBrowserService.getBrowser).mockReturnValue({
      id: 'browser-2',
      mode: 'vm',
      pageIds: new Set(['page-2']),
      currentPageId: 'page-2',
      createdAt: new Date(),
      lastAccessedAt: new Date(),
    } as never);

    const result = await toolExecutor.executeForBrowser(
      'browser_list_pages',
      'browser-2',
      { extra: true },
      async () => ({ content: [] }),
    );

    expect(result.isError).toBeFalsy();
    expect(mockDelegator.executeTool).toHaveBeenCalledWith('browser_list_pages', {
      browserId: 'browser-2',
      extra: true,
    });
  });

  it('should treat vm browsers as extension mode for checks', () => {
    vi.mocked(mockBrowserService.getBrowser).mockReturnValue({ mode: 'vm' } as never);

    expect(toolExecutor.isBrowserExtensionMode('browser-3')).toBe(true);
  });

  it('wraps page execution in a telemetry span', async () => {
    vi.mocked(mockPageRegistry.get).mockReturnValue({
      id: 'page-1',
      mode: 'playwright',
      browserId: 'browser-1',
      page: {} as never,
      context: {} as never,
      browser: {} as never,
      url: 'https://example.com',
      title: 'Example',
      createdAt: new Date(),
      lastAccessedAt: new Date(),
    } as never);

    await toolExecutor.execute('browser_navigate', 'page-1', { url: 'https://example.com' }, async () => ({
      content: [],
    }));

    expect(mockTelemetry.runInSpan).toHaveBeenCalledWith(
      'browse_tool.tool_executor.page',
      expect.objectContaining({
        attributes: expect.objectContaining({
          'browse_tool.tool.name': 'browser_navigate',
          'browse_tool.page.id': 'page-1',
        }),
      }),
      expect.any(Function),
    );
  });

  it('returns available page hints when a requested page is stale', async () => {
    vi.mocked(mockPageRegistry.get).mockReturnValue(undefined);
    vi.mocked(mockPageRegistry.list).mockReturnValue([
      {
        id: 'page-2',
        mode: 'extension',
        browserId: 'browser-1',
        url: 'https://example.com/current',
        title: 'Current Page',
        createdAt: new Date(),
        lastAccessedAt: new Date(),
      } as never,
    ]);

    const result = await toolExecutor.execute('browser_click', 'page-26', {}, async () => ({ content: [] }));

    expect(result.isError).toBe(true);
    expect(result.content[0].type).toBe('text');
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('Page "page-26" not found');
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('page-2');
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('browser_list_pages');
  });

  it('treats another session page in extension mode as missing and never delegates it', async () => {
    const theirs = {
      id: 'page-1',
      mode: 'extension',
      browserId: 'browser-1',
      ownerId: 'po-a',
      url: 'https://secret.example/a',
      title: 'A',
      createdAt: new Date(),
      lastAccessedAt: new Date(),
    } as never;
    vi.mocked(mockPageRegistry.get).mockReturnValue(theirs);
    vi.mocked(mockPageRegistry.list).mockReturnValue([theirs]);

    const result = await runWithOwner('po-b', () =>
      toolExecutor.execute('browser_snapshot', 'page-1', {}, async () => ({ content: [] })),
    );

    expect(result.isError).toBe(true);
    const text = result.content.filter((item) => item.type === 'text')[0].text;
    expect(text).toContain('Page "page-1" not found. No pages are currently registered.');
    expect(text).not.toContain('secret.example');
    expect(mockDelegator.executeTool).not.toHaveBeenCalled();
  });

  describe('page metadata', () => {
    const playwrightEntry = { id: 'page-1', mode: 'playwright', browserId: 'browser-1', page: {} } as never;

    it('refreshes the registry after a playwright tool returns, so a listing is never a navigation behind', async () => {
      vi.mocked(mockPageRegistry.get).mockReturnValue(playwrightEntry);
      const order: string[] = [];
      vi.mocked(mockPageRegistry.updateMetadata).mockImplementation(async () => {
        order.push('refresh');
      });

      const result = await toolExecutor.execute('browser_navigate', 'page-1', {}, async () => {
        order.push('tool');
        return { content: [{ type: 'text', text: 'done' }] };
      });

      expect(result.content).toEqual([{ type: 'text', text: 'done' }]);
      expect(order).toEqual(['tool', 'refresh']);
      expect(mockPageRegistry.updateMetadata).toHaveBeenCalledWith('page-1');
    });

    it('keeps the tool result when the page closed or is mid-navigation and the refresh fails', async () => {
      vi.mocked(mockPageRegistry.get).mockReturnValue(playwrightEntry);
      vi.mocked(mockPageRegistry.updateMetadata).mockRejectedValue(new Error('Execution context was destroyed'));

      const result = await toolExecutor.execute('browser_click', 'page-1', {}, async () => ({
        content: [{ type: 'text', text: 'clicked' }],
      }));

      expect(result.content).toEqual([{ type: 'text', text: 'clicked' }]);
      expect(result.isError).toBeFalsy();
    });

    it('does not touch the registry for an extension page, which has no page to read', async () => {
      vi.mocked(mockPageRegistry.get).mockReturnValue({
        id: 'page-1',
        mode: 'extension',
        browserId: 'browser-1',
        page: undefined,
      } as never);

      await toolExecutor.execute('browser_navigate', 'page-1', {}, async () => ({ content: [] }));

      expect(mockPageRegistry.updateMetadata).not.toHaveBeenCalled();
    });
  });

  describe('sensitive capture fencing', () => {
    it('isolates capture suppression by runtime and blocks in-flight captures that become suppressed', async () => {
      const page = {} as never;
      const entry = {
        id: 'cap-page',
        mode: 'playwright' as const,
        browserId: 'browser-1',
        page,
      };
      vi.mocked(mockPageRegistry.get).mockReturnValue(entry as never);

      // Suppression from another runtime must not block this runtime.
      suppressCapture('cap-page', undefined, { runtimeId: 'other-runtime', generation: 1, pageToken: page });
      const allowed = await toolExecutor.execute('browser_screenshot', 'cap-page', {}, async () => ({
        content: [{ type: 'text', text: 'image-ok' }],
      }));
      expect(allowed.isError).toBeFalsy();
      expect(allowed.content).toEqual([{ type: 'text', text: 'image-ok' }]);

      // Suppression entered while a capture tool is in flight must discard the result.
      const runtimeId = getRuntimeSuppressionId(mockPageRegistry);
      const inFlightBlocked = await toolExecutor.execute('browser_screenshot', 'cap-page', {}, async () => {
        suppressCapture('cap-page', undefined, { runtimeId, generation: 1, pageToken: page });
        return { content: [{ type: 'text', text: 'secret-image' }] };
      });
      expect(inFlightBlocked.isError).toBe(true);
      expect(inFlightBlocked.content).toEqual([
        { type: 'text', text: 'Capture is suppressed on a page that received sensitive input' },
      ]);
    });

    it('keeps blanket suppression for snapshot, pdf, and extension screenshots even with allowMaskedPlaywrightScreenshot', async () => {
      const page = {} as never;
      const runtimeId = getRuntimeSuppressionId(mockPageRegistry);
      const pwEntry = { id: 'blanket-pw', mode: 'playwright' as const, browserId: 'browser-1', page };
      const extEntry = { id: 'blanket-ext', mode: 'extension' as const, browserId: 'browser-1', page: undefined };

      suppressCapture('blanket-pw', undefined, { runtimeId, generation: 1, pageToken: page });
      suppressCapture('blanket-ext', undefined, { runtimeId, generation: 1, pageToken: extEntry });

      vi.mocked(mockPageRegistry.get).mockReturnValue(pwEntry as never);
      for (const toolName of ['browser_snapshot', 'browser_pdf']) {
        const executor = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'leaked' }] });
        const result = await toolExecutor.execute(toolName, 'blanket-pw', {}, executor, {
          allowMaskedPlaywrightScreenshot: true,
        });
        expect(result.isError).toBe(true);
        expect(result.content).toEqual([
          { type: 'text', text: 'Capture is suppressed on a page that received sensitive input' },
        ]);
        expect(executor).not.toHaveBeenCalled();
      }

      vi.mocked(mockPageRegistry.get).mockReturnValue(extEntry as never);
      const extResult = await toolExecutor.execute(
        'browser_screenshot',
        'blanket-ext',
        {},
        async () => ({ content: [{ type: 'text', text: 'leaked' }] }),
        { allowMaskedPlaywrightScreenshot: true },
      );
      expect(extResult.isError).toBe(true);
      expect(extResult.content).toEqual([
        { type: 'text', text: 'Capture is suppressed on a page that received sensitive input' },
      ]);
      expect(mockDelegator.executeTool).not.toHaveBeenCalled();
    });

    it('allows masked Playwright screenshots on already-suppressed pages and blocks unmasked in-flight ones', async () => {
      const page = {} as never;
      const runtimeId = getRuntimeSuppressionId(mockPageRegistry);
      const entry = { id: 'masked-pw', mode: 'playwright' as const, browserId: 'browser-1', page };
      vi.mocked(mockPageRegistry.get).mockReturnValue(entry as never);

      // Started unsuppressed, became suppressed in flight -> must still be blocked.
      const inFlight = await toolExecutor.execute(
        'browser_screenshot',
        'masked-pw',
        {},
        async (context) => {
          expect(context.captureSuppressedAtStart).toBe(false);
          suppressCapture('masked-pw', undefined, { runtimeId, generation: 1, pageToken: page });
          return { content: [{ type: 'text', text: 'unmasked-image' }] };
        },
        { allowMaskedPlaywrightScreenshot: true },
      );
      expect(inFlight.isError).toBe(true);
      expect(inFlight.content).toEqual([
        { type: 'text', text: 'Capture is suppressed on a page that received sensitive input' },
      ]);

      // Already suppressed at start -> executor runs with captureSuppressedAtStart: true.
      const masked = await toolExecutor.execute(
        'browser_screenshot',
        'masked-pw',
        {},
        async (context) => {
          expect(context.captureSuppressedAtStart).toBe(true);
          return { content: [{ type: 'text', text: 'masked-image' }] };
        },
        { allowMaskedPlaywrightScreenshot: true },
      );
      expect(masked.isError).toBeFalsy();
      expect(masked.content).toEqual([{ type: 'text', text: 'masked-image' }]);
    });
  });
});
