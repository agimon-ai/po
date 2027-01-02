/**
 * In-process helper tests: tool calls as plain values, owner isolation, and bounded shutdown.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { nodeAsyncContext, type BrowseRuntime } from '../../src/container/index';
import { callBrowseTool, livePage, shutdownBrowseRuntime } from '../../src/container/inProcess';
import { ExtensionPageProxy } from '../../src/services/ExtensionPageProxy';
import { PageRegistry } from '../../src/services/PageRegistry';
import type { Tool } from '../../src/types/index';
import { assertPageOwnership, bindOwnerAsyncContext, runWithOwner } from '../../src/utils/ownerContext';

bindOwnerAsyncContext(nodeAsyncContext());

const HUB_BUDGET_MS = 2000;

function fakeTool(name: string, execute: (input: Record<string, unknown>) => Promise<CallToolResult>): Tool {
  const schema = z.object({
    pageId: z.string().optional(),
    type: z.enum(['png', 'jpeg']).optional(),
    count: z.number().optional(),
  });
  return {
    getDefinition: () => ({ name, description: name, inputSchema: z.toJSONSchema(schema) }),
    getInputSchema: () => schema,
    execute: (input) => execute(input as Record<string, unknown>),
  };
}

let directory: string | undefined;
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

describe('callBrowseTool', () => {
  it.each([
    'browser_snapshot',
    'browser_screenshot',
    'browser_start_recording',
    'browser_download',
    'browser_launch',
    'browser_wait_for',
  ])('refuses ordinary %s during a nested Live hook', async (name) => {
    const execute = vi.fn();
    await expect(
      runWithOwner(
        'live',
        () => callBrowseTool(fakeTool(name, execute), { videoDir: '/unused' }),
        undefined,
        undefined,
        undefined,
        'record',
      ),
    ).rejects.toThrow('live_browse_member_not_allowed');
    expect(execute).not.toHaveBeenCalled();
  });
  it('returns text and images and validates input against the tool schema', async () => {
    const execute = vi.fn(async () => ({
      content: [
        { type: 'text' as const, text: 'one' },
        { type: 'image' as const, data: 'AAAA', mimeType: 'image/png' },
        { type: 'text' as const, text: 'two' },
      ],
    }));
    const output = await callBrowseTool(fakeTool('browser_probe', execute), { count: 3 });
    expect(output).toEqual({ text: 'one\ntwo', images: [{ data: 'AAAA', mimeType: 'image/png' }] });
    expect(execute).toHaveBeenCalledWith({ count: 3 });
    await expect(callBrowseTool(fakeTool('browser_probe', execute), { count: 'many' })).rejects.toThrow(/count/u);
  });

  it('throws the tool message when the result is an error', async () => {
    const tool = fakeTool('browser_probe', async () => ({
      content: [{ type: 'text', text: 'Page gone' }],
      isError: true,
    }));
    await expect(callBrowseTool(tool, {})).rejects.toThrow('Page gone');
    const silent = fakeTool('browser_probe', async () => ({ content: [], isError: true }));
    await expect(callBrowseTool(silent, {})).rejects.toThrow('browser_probe failed.');
  });

  it('reads a saved Playwright screenshot back as an image', async () => {
    directory = mkdtempSync(join(tmpdir(), 'browse-in-process-'));
    const file = join(directory, 'shot.jpeg');
    writeFileSync(file, Buffer.from([1, 2, 3]));
    const tool = fakeTool('browser_screenshot', async () => ({
      content: [{ type: 'text', text: `Screenshot saved to: ${file}` }],
    }));
    await expect(callBrowseTool(tool, { type: 'jpeg' })).resolves.toEqual({
      text: `Screenshot saved to: ${file}`,
      images: [{ data: 'AQID', mimeType: 'image/jpeg' }],
    });
  });

  it('refuses another owner page when run under runWithOwner', async () => {
    const registry = new PageRegistry();
    const pageId = runWithOwner('po-a', () => registry.registerExtensionPage('browser-1', 7, 'about:blank', false));
    const tool = fakeTool('browser_probe', async (input) => {
      assertPageOwnership(registry.get(input.pageId as string)!, 'browser_probe');
      return { content: [{ type: 'text', text: 'ok' }] };
    });
    await expect(runWithOwner('po-a', () => callBrowseTool(tool, { pageId }))).resolves.toMatchObject({ text: 'ok' });
    await expect(runWithOwner('po-b', () => callBrowseTool(tool, { pageId }))).rejects.toThrow(/agent session "po-a"/u);
  });
});

describe('livePage', () => {
  it('returns the Playwright page, or an extension proxy aimed at the tab', () => {
    const runtime = { extensionTaskQueue: {} } as unknown as BrowseRuntime;
    const page = {};
    expect(livePage(runtime, { id: 'page-1', browserId: 'b', page } as never)).toBe(page);
    const entry = { id: 'page-2', browserId: 'b2', url: 'https://example.org/sign-in' };
    const proxy = livePage(runtime, entry as never) as ExtensionPageProxy;
    expect(proxy.url()).toBe(entry.url);
    expect(proxy).toBeInstanceOf(ExtensionPageProxy);
    expect([proxy.pageId, proxy.browserId]).toEqual(['page-2', 'b2']);
  });
});

describe('shutdownBrowseRuntime', () => {
  function hangingRuntime() {
    const never = () => new Promise<void>(() => undefined);
    const fake = {
      browserService: {
        listBrowsers: () => [{ id: 'browser-1' }, { id: 'browser-2', pid: 22 }],
        closeBrowser: vi.fn(never),
      },
      stealthLauncher: { listBrowsers: () => [{ id: 'stealth-1', pid: 33 }], close: vi.fn(never) },
      browserProcessRegistry: {
        findBrowserProcess: vi.fn(async (id: string) =>
          id === 'browser-1' ? { pid: 11, metadata: { serverPid: process.pid } } : undefined,
        ),
        releaseBrowserProcess: vi.fn(async () => undefined),
      },
      idleCleanup: { stop: vi.fn() },
      webSocketHub: { stopLivenessSweep: vi.fn() },
      webServerManager: { stopServer: vi.fn(never) },
      dispose: vi.fn(never),
    };
    return { runtime: fake as unknown as BrowseRuntime, fake };
  }

  it('caps each close, SIGKILLs registered pids still alive, releases rows, and stays within budget', async () => {
    const { runtime, fake } = hangingRuntime();
    const kill = vi.fn((_pid: number) => undefined);
    const started = performance.now();
    await shutdownBrowseRuntime(runtime, { closeTimeoutMs: 200, isAlive: (pid) => pid !== 22, kill });
    expect(performance.now() - started).toBeLessThan(HUB_BUDGET_MS);
    expect(fake.browserService.closeBrowser).toHaveBeenCalledWith('browser-1');
    expect(fake.browserService.closeBrowser).toHaveBeenCalledWith('browser-2');
    expect(fake.stealthLauncher.close).toHaveBeenCalledWith('stealth-1');
    expect(kill).toHaveBeenCalledWith(11);
    expect(kill).toHaveBeenCalledWith(33);
    expect(kill).toHaveBeenCalledTimes(2);
    expect(fake.browserProcessRegistry.releaseBrowserProcess).toHaveBeenCalledWith('browser-1', { pid: 11 });
    expect(fake.browserProcessRegistry.releaseBrowserProcess).toHaveBeenCalledWith('browser-2', { pid: 22 });
    expect(fake.idleCleanup.stop).toHaveBeenCalledOnce();
    expect(fake.dispose).toHaveBeenCalledOnce();
  });

  it.each([undefined, process.pid + 1])(
    'does not acquire kill or release authority from serverPid=%s',
    async (serverPid) => {
      const { runtime, fake } = hangingRuntime();
      fake.browserProcessRegistry.findBrowserProcess.mockResolvedValue({ pid: 11, metadata: { serverPid } } as never);
      const kill = vi.fn();
      await shutdownBrowseRuntime(runtime, { closeTimeoutMs: 1, isAlive: () => true, kill });
      expect(kill).not.toHaveBeenCalledWith(11);
      expect(kill).toHaveBeenCalledWith(22);
      expect(fake.browserProcessRegistry.releaseBrowserProcess).not.toHaveBeenCalledWith(
        'browser-1',
        expect.anything(),
      );
    },
  );

  it('never signals or releases an attached browser even with an observed PID', async () => {
    const { runtime, fake } = hangingRuntime();
    vi.spyOn(fake.browserService, 'listBrowsers').mockReturnValue([
      { id: 'attached', pid: 11, externalProcess: true },
    ] as never);
    const kill = vi.fn();
    await shutdownBrowseRuntime(runtime, { closeTimeoutMs: 1, isAlive: () => true, kill });
    expect(kill).not.toHaveBeenCalledWith(11);
    expect(fake.browserProcessRegistry.findBrowserProcess).not.toHaveBeenCalled();
    expect(fake.browserProcessRegistry.releaseBrowserProcess).not.toHaveBeenCalled();
  });

  it('meets the budget with the default 1200 ms close cap', async () => {
    const { runtime } = hangingRuntime();
    const started = performance.now();
    await shutdownBrowseRuntime(runtime, { isAlive: () => false });
    expect(performance.now() - started).toBeLessThan(HUB_BUDGET_MS);
  });
});
