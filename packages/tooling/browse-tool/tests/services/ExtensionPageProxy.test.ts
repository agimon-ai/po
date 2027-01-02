import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_TOOL_TIMEOUT_MS } from '../../src/constants/timeouts.js';
import { nodeToolFs } from '../../src/container/index.js';
import { ExtensionPageProxy } from '../../src/services/ExtensionPageProxy.js';
import type { ExtensionTaskQueue } from '../../src/services/ExtensionTaskQueue.js';

describe('ExtensionPageProxy', () => {
  let taskQueue: ExtensionTaskQueue;
  let proxy: ExtensionPageProxy;
  let tempDirs: string[];

  beforeEach(() => {
    tempDirs = [];
    taskQueue = {
      queueTask: vi.fn().mockResolvedValue({
        taskId: 'task-1',
        success: true,
        result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] },
      }),
    } as unknown as ExtensionTaskQueue;

    proxy = new ExtensionPageProxy(taskQueue, path, nodeToolFs());
    proxy.setTarget('page-1', 'browser-1');
    vi.clearAllMocks();
  });

  it('distinguishes unknown URLs from observed blank tabs and retains metadata on failure', async () => {
    const read = vi.spyOn(proxy, 'evaluate').mockRejectedValue(new Error('timeout'));
    proxy.setTarget('page-2', 'browser-1');
    expect(proxy.url()).toBe('');
    proxy.setTarget('page-3', 'browser-1', 'https://example.org/');
    await Promise.resolve();
    expect(proxy.url()).toBe('https://example.org/');
    read.mockResolvedValueOnce('about:blank');
    await proxy.currentUrlAsync();
    expect(proxy.url()).toBe('about:blank');
  });

  it('ignores a late blank URL from before navigation', async () => {
    let finish!: (url: string) => void;
    const delayed = new Promise<string>((resolve) => {
      finish = resolve;
    });
    vi.spyOn(proxy, 'evaluate').mockReturnValueOnce(delayed);
    const refresh = proxy.currentUrlAsync();
    await proxy.goto('https://example.org/');
    finish('about:blank');
    await refresh;
    expect(proxy.url()).toBe('https://example.org/');
  });

  afterEach(() => {
    for (const tempDir of tempDirs) {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('should send string waits through the response wait task', async () => {
    await proxy.waitForResponse('https://example.com/api/data');

    expect(taskQueue.queueTask).toHaveBeenCalledWith(
      'browser_wait_for_response',
      expect.objectContaining({ pageId: 'page-1', url: 'https://example.com/api/data' }),
      DEFAULT_TOOL_TIMEOUT_MS,
      'browser-1',
    );
  });

  it('should forward click position offsets to the extension click task', async () => {
    await proxy.click('a.related', { position: { x: 4, y: 6 } });

    expect(taskQueue.queueTask).toHaveBeenCalledWith(
      'browser_click',
      expect.objectContaining({ pageId: 'page-1', selector: 'a.related', position: { x: 4, y: 6 } }),
      DEFAULT_TOOL_TIMEOUT_MS,
      'browser-1',
    );
  });

  it('should reject function predicates for response waits', async () => {
    await expect(proxy.waitForResponse(() => true)).rejects.toThrow('string or RegExp');
  });

  it('should clear storage state through the extension task queue', async () => {
    await proxy.clearStorageState();

    expect(taskQueue.queueTask).toHaveBeenCalledWith(
      'browser_clear_storage_state',
      { pageId: 'page-1' },
      DEFAULT_TOOL_TIMEOUT_MS,
      'browser-1',
    );
  });

  it('should save extension screenshot image content to the requested path', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'browse-tool-proxy-'));
    tempDirs.push(tempDir);
    const outputPath = join(tempDir, 'capture.png');
    vi.mocked(taskQueue.queueTask).mockResolvedValueOnce({
      taskId: 'task-screenshot',
      success: true,
      result: {
        content: [
          {
            type: 'image',
            data: Buffer.from('screenshot-bytes').toString('base64'),
            mimeType: 'image/png',
          },
        ],
      },
    });

    const savedPath = await proxy.screenshot({ path: outputPath, type: 'png' });

    expect(savedPath).toBe(outputPath);
    expect(readFileSync(outputPath, 'utf8')).toBe('screenshot-bytes');
    expect(taskQueue.queueTask).toHaveBeenCalledWith(
      'browser_screenshot',
      {
        pageId: 'page-1',
        path: outputPath,
        fullPage: undefined,
        type: 'png',
        format: 'png',
      },
      DEFAULT_TOOL_TIMEOUT_MS,
      'browser-1',
    );
  });

  it('should evaluate an element handle and run code against the marked element', async () => {
    vi.mocked(taskQueue.queueTask)
      .mockResolvedValueOnce({
        taskId: 'task-handle',
        success: true,
        result: { content: [{ type: 'text', text: JSON.stringify({ element: true }) }] },
      })
      .mockResolvedValueOnce({
        taskId: 'task-evaluate',
        success: true,
        result: { content: [{ type: 'text', text: JSON.stringify({ accept: 'image/*', multiple: false }) }] },
      });

    const handle = await proxy.evaluateHandle(() => document.querySelector('input[type="file"]'));
    const element = handle.asElement();
    const info = await element?.evaluate((node) => ({
      accept: (node as HTMLInputElement).accept,
      multiple: (node as HTMLInputElement).multiple,
    }));

    expect(element).not.toBeNull();
    expect(info).toEqual({ accept: 'image/*', multiple: false });
    expect(taskQueue.queueTask).toHaveBeenNthCalledWith(
      1,
      'browser_evaluate_script',
      expect.objectContaining({
        pageId: 'page-1',
        script: expect.stringContaining('data-browse-tool-handle-id'),
      }),
      DEFAULT_TOOL_TIMEOUT_MS,
      'browser-1',
    );
    expect(taskQueue.queueTask).toHaveBeenNthCalledWith(
      2,
      'browser_evaluate_script',
      expect.objectContaining({
        pageId: 'page-1',
        script: expect.stringContaining('findMarkedElement'),
      }),
      DEFAULT_TOOL_TIMEOUT_MS,
      'browser-1',
    );
  });

  it('should set files through browser_upload_file for element handles', async () => {
    vi.mocked(taskQueue.queueTask)
      .mockResolvedValueOnce({
        taskId: 'task-handle',
        success: true,
        result: { content: [{ type: 'text', text: JSON.stringify({ element: true }) }] },
      })
      .mockResolvedValueOnce({
        taskId: 'task-upload',
        success: true,
        result: { content: [{ type: 'text', text: 'Uploaded 1 file(s) successfully' }] },
      });

    const handle = await proxy.evaluateHandle(() => document.querySelector('input[type="file"]'));
    const element = handle.asElement();
    await element?.setInputFiles('/tmp/example.png');

    expect(element).not.toBeNull();
    expect(taskQueue.queueTask).toHaveBeenNthCalledWith(
      2,
      'browser_upload_file',
      expect.objectContaining({
        pageId: 'page-1',
        selector: expect.stringContaining('data-browse-tool-handle-id'),
        files: '/tmp/example.png',
      }),
      DEFAULT_TOOL_TIMEOUT_MS,
      'browser-1',
    );
  });

  it('should return null from asElement for non-element handles', async () => {
    vi.mocked(taskQueue.queueTask).mockResolvedValueOnce({
      taskId: 'task-handle',
      success: true,
      result: { content: [{ type: 'text', text: JSON.stringify({ element: false }) }] },
    });

    const handle = await proxy.evaluateHandle(() => 42);

    expect(handle.asElement()).toBeNull();
  });
});
