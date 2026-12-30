import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { nodeBrowserServiceHost } from '../../src/container/index';
import { BrowserService } from '../../src/services/BrowserService';
function fixture() {
  const page = { id: 'p', ownerId: 'po-owner', browserId: 'b', extensionTabId: 9 };
  const reply = {
    tabId: 9,
    chromeWindowId: 7,
    left: 10,
    top: 20,
    width: 500,
    height: 500,
    recording: false,
    controls: [{ tagName: 'button', value: 'private', field: { topRect: { x: 4, y: 4, width: 50, height: 20 } } }],
  };
  const queueTask = vi.fn(async () => ({
    success: true,
    result: { content: [{ type: 'text', text: JSON.stringify(reply) }] },
  }));
  const service = new BrowserService(
    {} as never,
    { get: () => page } as never,
    {} as never,
    {} as never,
    undefined,
    undefined,
    undefined,
    { queueTask } as never,
    undefined,
    {},
    undefined,
    path,
    undefined,
    nodeBrowserServiceHost(),
  );
  service.registerExtensionBrowserWithId('b');
  const browser = service.getBrowser('b')!;
  Object.assign(browser, {
    pid: 123,
    headless: false,
    externalProcess: false,
    currentPageId: 'another',
    pageIds: new Set(['p']),
  });
  const read = (content = true) => service.liveViewport('po-owner', 'p', 'ephemeral', content);
  return { read, page, browser, queueTask, reply };
}
describe('Live backend eligibility', () => {
  it('uses the requested page, and returns a projection not raw extension data', async () => {
    const { read, queueTask } = fixture();
    const result = await read();
    expect(result?.bounds).toMatchObject({ pid: 123, tabId: 9, chromeWindowId: 7 });
    expect(result?.controls).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('private');
    expect(queueTask).toHaveBeenCalledWith(
      'browser_live_viewport',
      { pageId: 'p', tabId: 9, liveRetention: 'ephemeral', read: true },
      2000,
      'b',
    );
  });
  it.each([
    { mode: 'playwright' },
    { mode: 'vm' },
    { headless: true },
    { headless: undefined },
    { externalProcess: true },
    { engine: 'cloak' },
    { pid: undefined },
  ])('denies unqualified target %o before queueing', async (change) => {
    const { browser, read, queueTask } = fixture();
    Object.assign(browser, change);
    expect(await read()).toBeUndefined();
    expect(queueTask).not.toHaveBeenCalled();
  });
  it('requires exact ownership before and after the extension response', async () => {
    const { page, read, queueTask } = fixture();
    page.ownerId = '';
    expect(await read()).toBeUndefined();
    expect(queueTask).not.toHaveBeenCalled();
    page.ownerId = 'po-owner';
    const pending = read();
    page.ownerId = 'po-another';
    expect(await pending).toBeUndefined();
  });
  it('reports preexisting recordings without reading, and rejects mismatched tabs and out-of-window controls', async () => {
    const { read, browser, queueTask, reply } = fixture();
    browser.extensionRecording = { active: true } as never;
    expect(await read()).toBeUndefined();
    expect(queueTask).not.toHaveBeenCalled();
    expect((await read(false))?.recording).toBe(true);
    browser.extensionRecording = undefined;
    reply.tabId = 10;
    expect(await read()).toBeUndefined();
    reply.tabId = 9;
    reply.controls[0]!.field.topRect.x = 490;
    expect(await read()).toBeUndefined();
  });
});
