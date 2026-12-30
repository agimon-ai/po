import type { BrowseRuntime } from '@agimon-ai/po-browse-tool';
import { describe, expect, it, vi } from 'vitest';

import { createDaemonClient } from '../../../src/services/daemonClient';

const ACCESSED_AT = new Date('2026-01-01T00:00:00.000Z');

function page() {
  return {
    url: () => 'https://a.test/path?token=x',
    title: async () => 'A',
    screenshot: vi.fn(async () => Buffer.from([1, 2])),
    isClosed: () => false,
    close: vi.fn(async () => undefined),
  };
}

/** A runtime holding one playwright page for session A and one for session B. */
function setup() {
  const pages = new Map(
    [
      { id: 'page-1', ownerId: 'po-a', browserId: 'b1', page: page() },
      { id: 'page-2', ownerId: 'po-b', browserId: 'b2', page: page() },
    ].map((entry) => [
      entry.id,
      { ...entry, mode: 'playwright', url: 'https://a.test/', title: 'A', lastAccessedAt: ACCESSED_AT },
    ]),
  );
  const browsers = new Map([
    ['b1', { id: 'b1', profileName: 'work', headless: false, currentPageId: 'page-1' }],
    ['b2', { id: 'b2', headless: true, currentPageId: 'page-2' }],
  ]);
  const runtime = {
    pageRegistry: {
      get: (id: string) => pages.get(id),
      findByOwner: (owner: string) => [...pages.values()].filter((entry) => entry.ownerId === owner),
      updateMetadata: vi.fn(async () => undefined),
    },
    browserService: { getBrowser: (id: string) => browsers.get(id), listRecentCrashes: () => [] },
    telemetry: { log: vi.fn() },
  } as unknown as BrowseRuntime;
  const closing = new AbortController();
  return { runtime, pages, closing, client: createDaemonClient({ runtime, closing: closing.signal }) };
}

describe('daemonClient', () => {
  it('requires explicit push admission, an active generation and an owned private page before pinning', async () => {
    const { runtime, closing, client } = setup();
    expect(client.subscribeFrames).toBeUndefined();
    const generation = new AbortController();
    const runPage = vi.fn(() => {
      throw new Error('unexpected page pin');
    });
    const enabled = createDaemonClient(
      { runtime, closing: closing.signal, runPage },
      {
        owner: 'po-a',
        binding: () => ({ signal: generation.signal, current: () => !generation.signal.aborted }),
      },
    );
    const open = (owner: string, id: string) => enabled.subscribeFrames!(owner, id, closing.signal, vi.fn());
    await open('po-b', 'page-2');
    await open('po-a', 'page-2');
    const browser = runtime.browserService.getBrowser('b1')!;
    Object.assign(browser, { profileName: 'po-shared-search' });
    await open('po-a', 'page-1');
    Object.assign(browser, { profileName: 'work' });
    generation.abort();
    await open('po-a', 'page-1');
    expect(runPage).not.toHaveBeenCalled();
  });
  it('does not expose managed tabs through grant-unaware live controls', async () => {
    const { client, runtime, pages } = setup();
    Object.assign(runtime.browserService.getBrowser('b1')!, { profileName: 'po-shared-search' });
    expect(await client.listBrowsers('po-a')).toEqual([]);
    expect(await client.fetchFrame('po-a', 'page-1', 'png')).toEqual({ state: 'closed' });
    expect(await client.closePage('po-a', 'page-1')).toBe(false);
    expect(pages.get('page-1')!.page.close).not.toHaveBeenCalled();
  });
  it('lists only the pages its owner holds, with opaque page ids', async () => {
    const { client } = setup();
    expect(await client.listBrowsers('po-a')).toEqual([
      {
        id: 'b1',
        profileName: 'work',
        headless: false,
        pages: [
          { id: 'page-1', url: 'https://a.test/', title: 'A', lastAccessedAt: ACCESSED_AT.getTime(), current: true },
        ],
      },
    ]);
    expect(await client.listBrowsers('po-b')).toMatchObject([{ id: 'b2', pages: [{ id: 'page-2' }] }]);
  });

  it("keeps session A from fetching session B's frames", async () => {
    const { client, pages } = setup();
    expect(await client.fetchFrame('po-a', 'page-2', 'png')).toEqual({ state: 'closed' });
    expect(await client.fetchFrame('po-a', 'page-2', 'jpeg')).toEqual({ state: 'closed' });
    expect(pages.get('page-2')!.page.screenshot).not.toHaveBeenCalled();
    expect(await client.fetchFrame('po-b', 'page-2', 'png')).toMatchObject({ state: 'ok', contentType: 'image/png' });
  });

  it('closes only its own pages, and nothing once the runtime is closing', async () => {
    const { client, closing, pages } = setup();
    expect(await client.closePage('po-a', 'page-2')).toBe(false);
    expect(pages.get('page-2')!.page.close).not.toHaveBeenCalled();
    expect(await client.closePage('po-a', 'page-1')).toBe(true);
    expect(pages.get('page-1')!.page.close).toHaveBeenCalledOnce();
    closing.abort();
    expect(await client.closePage('po-b', 'page-2')).toBe(false);
  });

  it("refuses input on another session's page, and all input once the runtime is closing", async () => {
    const { client, closing } = setup();
    expect(await client.interact('po-a', 'page-2', { kind: 'reload' })).toEqual({ state: 'closed' });
    closing.abort();
    expect(await client.interact('po-a', 'page-1', { kind: 'reload' })).toEqual({ state: 'closed' });
  });

  it('answers nothing once the runtime is closing', async () => {
    const { client, closing, pages } = setup();
    closing.abort();
    expect(await client.listBrowsers('po-a')).toBeUndefined();
    expect(await client.fetchFrame('po-a', 'page-1', 'png')).toEqual({ state: 'closed' });
    expect(pages.get('page-1')!.page.screenshot).not.toHaveBeenCalled();
  });

  it('answers nothing for an aborted poll or a malformed owner', async () => {
    const { client } = setup();
    expect(await client.listBrowsers('po-a', AbortSignal.abort())).toBeUndefined();
    expect(await client.listBrowsers('po a/../b')).toBeUndefined();
  });

  it('treats a runtime that throws mid-read as no answer', async () => {
    const { runtime, closing } = setup();
    const broken = {
      ...runtime,
      pageRegistry: {
        get: () => {
          throw new Error('torn down');
        },
        findByOwner: () => {
          throw new Error('torn down');
        },
      },
    } as unknown as BrowseRuntime;
    const client = createDaemonClient({ runtime: broken, closing: closing.signal });
    expect(await client.listBrowsers('po-a')).toBeUndefined();
    expect(await client.fetchFrame('po-a', 'page-1', 'png')).toEqual({ state: 'error' });
    expect(await client.closePage('po-a', 'page-1')).toBe(false);
    const unsub = client.subscribeActivity?.('po-a', vi.fn());
    expect(typeof unsub).toBe('function');
    unsub?.();
  });

  it('subscribes to optional pageRegistry activity invalidations and suppresses late or closing callbacks', () => {
    const { runtime, closing } = setup();
    let listener: (() => void) | undefined;
    const unsubscribe = vi.fn();
    const subscribeActivity = vi.fn((ownerId: string, fn: () => void) => {
      expect(ownerId).toBe('po-a');
      listener = fn;
      return unsubscribe;
    });
    Object.assign(runtime.pageRegistry, { subscribeActivity });
    const client = createDaemonClient({ runtime, closing: closing.signal });
    const onActivity = vi.fn();
    const stop = client.subscribeActivity!('po-a', onActivity);
    expect(subscribeActivity).toHaveBeenCalledOnce();
    listener!();
    expect(onActivity).toHaveBeenCalledOnce();
    stop();
    stop();
    expect(unsubscribe).toHaveBeenCalledOnce();
    listener!();
    expect(onActivity).toHaveBeenCalledOnce();

    const onAfterClose = vi.fn();
    const stop2 = client.subscribeActivity!('po-a', onAfterClose);
    closing.abort();
    listener!();
    expect(onAfterClose).not.toHaveBeenCalled();
    stop2();
    const noop = client.subscribeActivity!('po-a', onAfterClose);
    expect(subscribeActivity).toHaveBeenCalledTimes(2);
    noop();
  });

  it('returns a safe no-op when pageRegistry lacks subscribeActivity', () => {
    const { client } = setup();
    const stop = client.subscribeActivity!('po-a', vi.fn());
    expect(() => stop()).not.toThrow();
  });
});

it('settles a pending driver read when the session retires, ignoring late frame bytes', async () => {
  const { client, pages, closing } = setup();
  let finish!: () => void;
  const shot = pages.get('page-1')!.page.screenshot;
  shot.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve(Buffer.from([1]));
      }),
  );
  const frame = client.fetchFrame('po-a', 'page-1', 'png');
  await vi.waitFor(() => expect(shot).toHaveBeenCalledOnce());
  closing.abort();
  await expect(frame).resolves.toEqual({ state: 'closed' });
  finish();
});
