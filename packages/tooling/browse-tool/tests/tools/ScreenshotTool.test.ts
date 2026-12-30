/**
 * ScreenshotTool Tests
 */

import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { inflateSync } from 'node:zlib';

import type { CallToolResult } from '@modelcontextprotocol/server';
import { chromium, type ElementHandle, type Frame, type Locator, type Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { nodeToolFs } from '../../src/container/index.js';
import type { IBrowserService } from '../../src/services/BrowserService';
import type { IPageRegistry, PageEntry } from '../../src/services/PageRegistry';
import {
  getRuntimeSuppressionId,
  runWithSensitiveInput,
  suppressCapture,
  type SensitiveInputPolicy,
} from '../../src/services/SensitiveInputPolicy';
import type { ToolExecutionContext, ToolExecutionOptions, ToolExecutor } from '../../src/services/ToolExecutor.js';
import { BaseTool, getSensitivePageMaskState } from '../../src/tools/BaseTool';
import { SENSITIVE_MASK_SELECTORS, ScreenshotTool } from '../../src/tools/ScreenshotTool';

function createMockPage(): Page {
  return {
    screenshot: vi.fn().mockResolvedValue(Buffer.from('')),
    $: vi.fn().mockResolvedValue({ screenshot: vi.fn().mockResolvedValue(Buffer.from('')) }),
  } as unknown as Page;
}

function createMockPageEntry(): PageEntry {
  return { id: 'page-1', page: createMockPage() } as unknown as PageEntry;
}

describe('ScreenshotTool', () => {
  let mockPageRegistry: IPageRegistry;
  let mockBrowserService: Partial<IBrowserService>;
  let tool: ScreenshotTool;

  beforeEach(() => {
    mockPageRegistry = { get: vi.fn().mockReturnValue(createMockPageEntry()) } as unknown as IPageRegistry;
    mockBrowserService = {};

    const mockToolExecutor = {
      execute: vi
        .fn()
        .mockImplementation(
          (
            _toolName: string,
            pageId: string,
            _args: Record<string, unknown>,
            playwrightExecutor: () => Promise<unknown>,
          ) => {
            const entry = mockPageRegistry.get(pageId);
            if (!entry) {
              return { content: [{ type: 'text', text: `Page "${pageId}" not found` }], isError: true };
            }
            return playwrightExecutor();
          },
        ),
    } as unknown as ToolExecutor;

    tool = new ScreenshotTool(
      mockPageRegistry as IPageRegistry,
      mockBrowserService as IBrowserService,
      mockToolExecutor,
      path,
      nodeToolFs(),
    );
  });

  it('should have correct metadata', () => {
    const definition = tool.getDefinition();
    expect(definition.name).toBe('browser_screenshot');
    expect(definition.description).toContain('screenshot');
    expect(definition.inputSchema).toBeDefined();
  });

  it('should execute successfully', async () => {
    const result = await tool.execute({ pageId: 'session-1' });

    expect(result.content).toBeDefined();
    expect(result.content[0].type).toBe('text');
    expect(result.isError).toBeFalsy();
  });

  it('writes screenshot buffer to explicit path without handing path to Playwright before suppression check', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'browse-explicit-'));
    try {
      const outPath = join(dir, 'custom-screenshot.png');
      const page = createMockPage();
      vi.mocked(page.screenshot).mockResolvedValue(Buffer.from('safe-png'));
      mockPageRegistry.get = vi.fn().mockReturnValue({ id: 'page-1', page } as unknown as PageEntry);

      const result = await tool.execute({ pageId: 'page-1', path: outPath });

      expect(result.isError).toBeFalsy();
      expect(vi.mocked(page.screenshot).mock.calls[0]?.[0]).not.toHaveProperty('path');
      expect(await readFile(outPath, 'utf8')).toBe('safe-png');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('masks password fields in each Playwright frame when requested', async () => {
    const page = createMockPage();
    const parentMask = {};
    const childMask = {};
    const parent = { locator: vi.fn().mockReturnValue(parentMask) };
    const child = { locator: vi.fn().mockReturnValue(childMask) };
    page.frames = vi.fn().mockReturnValue([parent, child]);
    mockPageRegistry.get = vi.fn().mockReturnValue({ id: 'page-1', page });

    expect((await tool.execute({ pageId: 'page-1', maskPasswords: true })).isError).toBeFalsy();
    expect(parent.locator).toHaveBeenCalledWith('input[type="password"]');
    expect(child.locator).toHaveBeenCalledWith('input[type="password"]');
    expect(page.screenshot).toHaveBeenCalledWith(expect.objectContaining({ mask: [parentMask, childMask] }));
  });

  it('should return a controlled error when the page cannot take screenshots', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue({ id: 'page-1', page: {} } as unknown as PageEntry);

    const result = await tool.execute({ pageId: 'page-1' });

    expect(result.isError).toBe(true);
    expect(result.content.filter((item) => item.type === 'text')[0].text).toContain('does not support screenshots');
  });

  it('should handle errors gracefully', async () => {
    mockPageRegistry.get = vi.fn().mockReturnValue(undefined);
    const result = await tool.execute({ pageId: 'invalid' });
    expect(result.isError).toBe(true);
  });

  describe('sensitive-input screenshot masking', () => {
    class TestSensitiveTool extends BaseTool<{ pageId: string; template: string }> {
      getInputSchema() {
        return z.object({ pageId: z.string(), template: z.string() });
      }
      getDefinition() {
        return { name: 'test_sensitive', description: 'test', inputSchema: {} };
      }
      async execute(input: { pageId: string; template: string }): Promise<CallToolResult> {
        return this.executeSensitiveInput({
          toolName: 'test_sensitive',
          pageId: input.pageId,
          args: {},
          valueKey: 'value',
          template: input.template,
          timeout: 1000,
          locate: async () => this.getLocator(),
          input: this.onInput,
        });
      }
      getLocator: () => Locator = () => ({}) as Locator;
      onInput: (handle: ElementHandle, value: string) => Promise<void> = async () => {};
    }

    function createPolicy(): SensitiveInputPolicy {
      const controller = new AbortController();
      return {
        allowedOrigins: ['https://example.com'],
        generation: 1,
        currentGeneration: () => 1,
        signal: controller.signal,
        resolveSecret: async () => 'super-secret-value',
        readEnv: () => undefined,
        onResolved: () => {},
      };
    }

    function createSuppressedMockPage(frames: Frame[]) {
      const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
      const page = {
        screenshot: vi.fn().mockResolvedValue(Buffer.from('masked-png')),
        $: vi.fn().mockResolvedValue({ screenshot: vi.fn().mockResolvedValue(Buffer.from('masked-el-png')) }),
        frames: vi.fn().mockReturnValue(frames),
        mainFrame: vi.fn().mockReturnValue(frames[0]),
        context: vi.fn().mockReturnValue(undefined),
        video: vi.fn().mockReturnValue(null),
        on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
          let set = listeners.get(event);
          if (!set) {
            set = new Set();
            listeners.set(event, set);
          }
          set.add(fn);
        }),
        once: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
          let set = listeners.get(event);
          if (!set) {
            set = new Set();
            listeners.set(event, set);
          }
          set.add(fn);
        }),
        off: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
          listeners.get(event)?.delete(fn);
        }),
      } as unknown as Page;
      return { page, listeners };
    }

    function createToolWithContext(pageRegistry: IPageRegistry) {
      const mockToolExecutor = {
        execute: vi
          .fn()
          .mockImplementation(
            (
              _toolName: string,
              pageId: string,
              _args: Record<string, unknown>,
              playwrightExecutor: (ctx: ToolExecutionContext) => Promise<CallToolResult>,
              options?: ToolExecutionOptions,
            ) => {
              const entry = pageRegistry.get(pageId);
              if (!entry) {
                return { content: [{ type: 'text', text: `Page "${pageId}" not found` }], isError: true };
              }
              expect(options?.allowMaskedPlaywrightScreenshot).toBe(true);
              return playwrightExecutor({ captureSuppressedAtStart: true });
            },
          ),
      } as unknown as ToolExecutor;
      return new ScreenshotTool(
        pageRegistry,
        { getBrowser: () => undefined } as unknown as IBrowserService,
        mockToolExecutor,
        path,
        nodeToolFs(),
      );
    }

    it('marks the actual targeted element before typing and masks all frames on suppressed screenshots', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'browse-mask-'));
      try {
        const outPath = join(dir, 'masked.png');
        const mainMask = {};
        const childMask = {};
        const mainFrame = {
          url: () => 'https://example.com',
          isDetached: () => false,
          locator: vi.fn().mockReturnValue(mainMask),
        } as unknown as Frame;
        const childFrame = {
          url: () => 'https://example.com/otp',
          isDetached: () => false,
          locator: vi.fn().mockReturnValue(childMask),
        } as unknown as Frame;
        const { page } = createSuppressedMockPage([mainFrame, childFrame]);
        const entry = { id: 'sens-page', mode: 'playwright', browserId: 'b-1', page } as unknown as PageEntry;
        const registry = { get: vi.fn().mockReturnValue(entry) } as unknown as IPageRegistry;

        const callOrder: string[] = [];
        const attrs = new Map<string, string>();
        const fakeHandle = {
          ownerFrame: vi.fn().mockResolvedValue(mainFrame),
          dispose: vi.fn().mockResolvedValue(undefined),
          evaluate: vi.fn(async (_fn: unknown, attr: string) => {
            callOrder.push('mark');
            attrs.set(attr, '1');
            return true;
          }),
        } as unknown as ElementHandle;

        const sensitiveTool = new TestSensitiveTool(
          registry,
          { getBrowser: () => undefined } as unknown as IBrowserService,
          {} as ToolExecutor,
        );
        sensitiveTool.getLocator = () =>
          ({ elementHandle: vi.fn().mockResolvedValue(fakeHandle) }) as unknown as Locator;
        sensitiveTool.onInput = async () => {
          callOrder.push('input');
        };

        const fillResult = await runWithSensitiveInput(createPolicy(), () =>
          sensitiveTool.execute({ pageId: 'sens-page', template: '{{ secrets.API_KEY }}' }),
        );
        expect(fillResult.isError).toBeFalsy();
        expect(callOrder).toEqual(['mark', 'input']);

        const maskState = getSensitivePageMaskState(page);
        expect(maskState).toBeDefined();
        expect(maskState?.unsafe).toBe(false);
        expect(attrs.get(maskState!.markerAttr)).toBe('1');

        const screenshotTool = createToolWithContext(registry);
        const result = await screenshotTool.execute({ pageId: 'sens-page', path: outPath });
        expect(result.isError).toBeFalsy();

        const expectedSelector = [`[${maskState!.markerAttr}="1"]`, ...SENSITIVE_MASK_SELECTORS].join(', ');
        expect(mainFrame.locator).toHaveBeenCalledWith(expectedSelector);
        expect(childFrame.locator).toHaveBeenCalledWith(expectedSelector);
        expect(page.screenshot).toHaveBeenCalledWith(
          expect.objectContaining({
            mask: [mainMask, childMask],
          }),
        );
        // Suppressed screenshots must capture to buffer (no path passed to Playwright) and write after safety checks.
        expect(vi.mocked(page.screenshot).mock.calls[0]?.[0]).not.toHaveProperty('path');
        expect(await readFile(outPath, 'utf8')).toBe('masked-png');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('withholds screenshot when page is suppressed without tracked target state', async () => {
      const mainFrame = { locator: vi.fn().mockReturnValue({}) } as unknown as Frame;
      const { page } = createSuppressedMockPage([mainFrame]);
      const entry = { id: 'no-state', mode: 'playwright', browserId: 'b-1', page } as unknown as PageEntry;
      const registry = { get: vi.fn().mockReturnValue(entry) } as unknown as IPageRegistry;
      const screenshotTool = createToolWithContext(registry);

      const result = await screenshotTool.execute({ pageId: 'no-state', path: '/tmp/should-not-write.png' });
      expect(result.isError).toBe(true);
      expect(result.content[0]).toEqual(
        expect.objectContaining({ type: 'text', text: expect.stringContaining('withheld') }),
      );
      expect(page.screenshot).not.toHaveBeenCalled();
    });

    it('withholds screenshot when marking the targeted element fails', async () => {
      const mainFrame = {
        url: () => 'https://example.com',
        isDetached: () => false,
        locator: vi.fn().mockReturnValue({}),
      } as unknown as Frame;
      const { page } = createSuppressedMockPage([mainFrame]);
      const entry = { id: 'bad-mark', mode: 'playwright', browserId: 'b-1', page } as unknown as PageEntry;
      const registry = { get: vi.fn().mockReturnValue(entry) } as unknown as IPageRegistry;

      const fakeHandle = {
        ownerFrame: vi.fn().mockResolvedValue(mainFrame),
        dispose: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn().mockRejectedValue(new Error('evaluate blocked')),
      } as unknown as ElementHandle;

      const sensitiveTool = new TestSensitiveTool(
        registry,
        { getBrowser: () => undefined } as unknown as IBrowserService,
        {} as ToolExecutor,
      );
      sensitiveTool.getLocator = () => ({ elementHandle: vi.fn().mockResolvedValue(fakeHandle) }) as unknown as Locator;

      await runWithSensitiveInput(createPolicy(), () =>
        sensitiveTool.execute({ pageId: 'bad-mark', template: '{{ secrets.PASS }}' }),
      );
      expect(getSensitivePageMaskState(page)?.unsafe).toBe(true);

      const screenshotTool = createToolWithContext(registry);
      const result = await screenshotTool.execute({ pageId: 'bad-mark', path: '/tmp/should-not-write.png' });
      expect(result.isError).toBe(true);
      expect(page.screenshot).not.toHaveBeenCalled();
    });

    it('withholds screenshot if a new frame appears while capture is in flight', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'browse-newframe-'));
      try {
        const outPath = join(dir, 'late-frame.png');
        const mainFrame = {
          url: () => 'https://example.com',
          isDetached: () => false,
          locator: vi.fn().mockReturnValue({}),
        } as unknown as Frame;
        const lateFrame = {
          url: () => 'https://example.com/late',
          isDetached: () => false,
          locator: vi.fn().mockReturnValue({}),
        } as unknown as Frame;
        const { page } = createSuppressedMockPage([mainFrame]);
        vi.mocked(page.screenshot).mockImplementation(async () => {
          vi.mocked(page.frames).mockReturnValue([mainFrame, lateFrame]);
          return Buffer.from('unsafe-png');
        });
        const entry = { id: 'race-frame', mode: 'playwright', browserId: 'b-1', page } as unknown as PageEntry;
        const registry = { get: vi.fn().mockReturnValue(entry) } as unknown as IPageRegistry;

        const fakeHandle = {
          ownerFrame: vi.fn().mockResolvedValue(mainFrame),
          dispose: vi.fn().mockResolvedValue(undefined),
          evaluate: vi.fn().mockResolvedValue(true),
        } as unknown as ElementHandle;
        const sensitiveTool = new TestSensitiveTool(
          registry,
          { getBrowser: () => undefined } as unknown as IBrowserService,
          {} as ToolExecutor,
        );
        sensitiveTool.getLocator = () =>
          ({ elementHandle: vi.fn().mockResolvedValue(fakeHandle) }) as unknown as Locator;

        await runWithSensitiveInput(createPolicy(), () =>
          sensitiveTool.execute({ pageId: 'race-frame', template: '{{ secrets.PASS }}' }),
        );

        const screenshotTool = createToolWithContext(registry);
        const result = await screenshotTool.execute({ pageId: 'race-frame', path: outPath });
        expect(result.isError).toBe(true);
        await expect(access(outPath)).rejects.toThrow();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('refuses selector screenshots on suppressed pages to avoid selector oracles', async () => {
      const mainFrame = {
        url: () => 'https://example.com',
        isDetached: () => false,
        locator: vi.fn().mockReturnValue({}),
      } as unknown as Frame;
      const { page } = createSuppressedMockPage([mainFrame]);
      const entry = { id: 'sel-oracle', mode: 'playwright', browserId: 'b-1', page } as unknown as PageEntry;
      const registry = { get: vi.fn().mockReturnValue(entry) } as unknown as IPageRegistry;
      const screenshotTool = createToolWithContext(registry);

      const result = await screenshotTool.execute({
        pageId: 'sel-oracle',
        selector: 'input[value^="s"]',
        path: '/tmp/should-not-write.png',
      });
      expect(result.isError).toBe(true);
      expect(page.$).not.toHaveBeenCalled();
      expect(page.screenshot).not.toHaveBeenCalled();
      const text = result.content[0]?.type === 'text' ? result.content[0].text : '';
      expect(text).not.toContain('input[value^="s"]');
    });

    it('withholds screenshot when a non-form target marker is missing or tampered', async () => {
      const locator = { count: vi.fn().mockResolvedValue(0) };
      const mainFrame = {
        url: () => 'https://example.com',
        isDetached: () => false,
        locator: vi.fn().mockReturnValue(locator),
      } as unknown as Frame;
      const { page } = createSuppressedMockPage([mainFrame]);
      const entry = { id: 'tampered', mode: 'playwright', browserId: 'b-1', page } as unknown as PageEntry;
      const registry = { get: vi.fn().mockReturnValue(entry) } as unknown as IPageRegistry;

      const fakeHandle = {
        ownerFrame: vi.fn().mockResolvedValue(mainFrame),
        dispose: vi.fn().mockResolvedValue(undefined),
        evaluate: vi.fn().mockResolvedValue({ marked: true, nonForm: true }),
      } as unknown as ElementHandle;
      const sensitiveTool = new TestSensitiveTool(
        registry,
        { getBrowser: () => undefined } as unknown as IBrowserService,
        {} as ToolExecutor,
      );
      sensitiveTool.getLocator = () => ({ elementHandle: vi.fn().mockResolvedValue(fakeHandle) }) as unknown as Locator;

      await runWithSensitiveInput(createPolicy(), () =>
        sensitiveTool.execute({ pageId: 'tampered', template: '{{ secrets.PASS }}' }),
      );

      const screenshotTool = createToolWithContext(registry);
      const result = await screenshotTool.execute({ pageId: 'tampered', path: '/tmp/should-not-write.png' });
      expect(result.isError).toBe(true);
      expect(page.screenshot).not.toHaveBeenCalled();
    });

    it('never writes a file if suppression enters during an unsuppressed screenshot', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'browse-inflight-'));
      try {
        const outPath = join(dir, 'inflight.png');
        const mainFrame = { locator: vi.fn().mockReturnValue({}) } as unknown as Frame;
        const { page } = createSuppressedMockPage([mainFrame]);
        const entry = { id: 'inflight-page', mode: 'playwright', browserId: 'b-1', page } as unknown as PageEntry;
        const registry = { get: vi.fn().mockReturnValue(entry) } as unknown as IPageRegistry;
        const runtimeId = getRuntimeSuppressionId(registry);

        vi.mocked(page.screenshot).mockImplementation(async () => {
          suppressCapture('inflight-page', page, { runtimeId, generation: 1, pageToken: page });
          return Buffer.from('unmasked-bytes');
        });

        const mockToolExecutor = {
          execute: vi
            .fn()
            .mockImplementation(
              (
                _toolName: string,
                _pageId: string,
                _args: Record<string, unknown>,
                playwrightExecutor: (ctx: ToolExecutionContext) => Promise<CallToolResult>,
              ) => playwrightExecutor({ captureSuppressedAtStart: false }),
            ),
        } as unknown as ToolExecutor;

        const screenshotTool = new ScreenshotTool(
          registry,
          { getBrowser: () => undefined } as unknown as IBrowserService,
          mockToolExecutor,
          path,
          nodeToolFs(),
        );

        const result = await screenshotTool.execute({ pageId: 'inflight-page', path: outPath });
        expect(result.isError).toBe(true);
        expect(vi.mocked(page.screenshot).mock.calls[0]?.[0]).not.toHaveProperty('path');
        await expect(access(outPath)).rejects.toThrow();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('masks actual pixels for password, revealed/re-rendered text, contenteditable, and iframe OTP fields while keeping status visible', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'browse-real-mask-'));
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage({ viewport: { width: 420, height: 420 } });
        const html = `
          <style>
            body { margin: 0; font: 16px sans-serif; background: #ffffff; }
            #status { width: 300px; height: 40px; background: #10b981; color: #000000; }
            input, textarea, #editable {
              display: block;
              width: 300px;
              height: 40px;
              margin: 8px 0;
              border: 0;
              background: #ff0000;
              color: #000000;
              font-size: 20px;
            }
            iframe { display: block; width: 300px; height: 60px; border: 0; }
          </style>
          <div id="status">LOGIN OK</div>
          <input id="pw" type="password" value="secret-pw" />
          <input id="revealed" type="text" value="revealed-secret" />
          <input id="rerendered" type="text" value="rerendered-no-attrs" />
          <div id="editable" contenteditable="true">editable-secret</div>
          <iframe id="otp-frame" srcdoc='<style>body{margin:0}input{width:300px;height:40px;border:0;background:#ff0000}</style><input value="123456" />'></iframe>
        `;
        await page.route('https://example.com/login', (route) =>
          route.fulfill({ contentType: 'text/html', body: html }),
        );
        await page.goto('https://example.com/login');

        const entry = { id: 'real-page', mode: 'playwright', browserId: 'b-1', page } as unknown as PageEntry;
        const registry = { get: vi.fn().mockReturnValue(entry) } as unknown as IPageRegistry;

        const sensitiveTool = new TestSensitiveTool(
          registry,
          { getBrowser: () => undefined } as unknown as IBrowserService,
          {} as ToolExecutor,
        );
        sensitiveTool.getLocator = () => page.locator('#revealed');
        sensitiveTool.onInput = async (handle, value) => {
          await handle.fill(value);
        };

        const fillResult = await runWithSensitiveInput(createPolicy(), () =>
          sensitiveTool.execute({ pageId: 'real-page', template: '{{ secrets.TOKEN }}' }),
        );
        expect(fillResult.isError).toBeFalsy();

        // Simulate marker tampering / re-render on #revealed: replace with a fresh unattributed text input.
        await page.evaluate(() => {
          const oldEl = document.getElementById('revealed');
          const fresh = document.createElement('input');
          fresh.id = 'revealed';
          fresh.type = 'text';
          fresh.value = 'revealed-after-rerender';
          oldEl?.replaceWith(fresh);
        });

        const outPath = join(dir, 'real-masked.png');
        const screenshotTool = createToolWithContext(registry);
        const result = await screenshotTool.execute({ pageId: 'real-page', path: outPath });
        expect(result.isError).toBeFalsy();

        const png = await readFile(outPath);
        const pixels = decodePng(png);

        const sampleBoxCenter = async (locator: Locator) => {
          const box = await locator.boundingBox();
          expect(box).not.toBeNull();
          const x = Math.floor(box!.x + box!.width / 2);
          const y = Math.floor(box!.y + box!.height / 2);
          return pixels.rgbAt(x, y);
        };

        const otpFrame = page.frameLocator('#otp-frame');
        // Every secret field must be masked with Playwright's solid mask color (not red #ff0000).
        for (const field of [
          page.locator('#pw'),
          page.locator('#revealed'),
          page.locator('#rerendered'),
          page.locator('#editable'),
          otpFrame.locator('input'),
        ]) {
          const [r, g, b] = await sampleBoxCenter(field);
          expect([r, g, b]).toEqual([255, 0, 255]);
        }

        // Status banner must remain unmasked (#10b981) so the agent can see page state.
        const [sr, sg, sb] = await sampleBoxCenter(page.locator('#status'));
        expect([sr, sg, sb]).not.toEqual([255, 0, 255]);
        expect(sg).toBeGreaterThan(sr);
        expect(sg).toBeGreaterThan(sb);
      } finally {
        await browser.close();
        await rm(dir, { recursive: true, force: true });
      }
    }, 30_000);
  });
});

function decodePng(buffer: Buffer): {
  width: number;
  height: number;
  rgbAt(x: number, y: number): [number, number, number];
} {
  let offset = 8; // PNG signature
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idatChunks: Buffer[] = [];

  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9] ?? 0;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const pixels = Buffer.alloc(height * stride);

  const paeth = (a: number, b: number, c: number) => {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  };

  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    const filter = raw[rowStart];
    const outRow = y * stride;
    for (let x = 0; x < stride; x++) {
      const val = raw[rowStart + 1 + x] ?? 0;
      const a = x >= bpp ? (pixels[outRow + x - bpp] ?? 0) : 0;
      const b = y > 0 ? (pixels[outRow - stride + x] ?? 0) : 0;
      const c = x >= bpp && y > 0 ? (pixels[outRow - stride + x - bpp] ?? 0) : 0;
      let recon = val;
      if (filter === 1) recon = (val + a) & 255;
      else if (filter === 2) recon = (val + b) & 255;
      else if (filter === 3) recon = (val + ((a + b) >> 1)) & 255;
      else if (filter === 4) recon = (val + paeth(a, b, c)) & 255;
      pixels[outRow + x] = recon;
    }
  }

  return {
    width,
    height,
    rgbAt(x: number, y: number): [number, number, number] {
      const idx = (y * width + x) * bpp;
      return [pixels[idx] ?? 0, pixels[idx + 1] ?? 0, pixels[idx + 2] ?? 0];
    },
  };
}
