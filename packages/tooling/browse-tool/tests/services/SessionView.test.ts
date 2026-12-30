import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { getRuntimeSuppressionId, suppressCapture } from '../../src/services/SensitiveInputPolicy';
import { createSessionView, type SessionViewDeps } from '../../src/services/SessionView';

const OWNER_A = 'po-session-a';
const OWNER_B = 'po-session-b';
const ACCESSED_AT = new Date('2026-01-01T00:00:00.000Z');

interface FakePage {
  url: Mock<() => string>;
  title: Mock<() => Promise<string>>;
  screenshot: Mock<() => Promise<Buffer>>;
  isClosed: Mock<() => boolean>;
  close?: Mock<() => Promise<void>>;
}

interface FakeEntry {
  id: string;
  mode: 'playwright' | 'extension';
  page?: FakePage;
  browserId: string;
  ownerId?: string;
  url: string;
  title: string;
  lastAccessedAt: Date;
}

interface FakeCrash {
  browserId: string;
  profileName?: string;
  headless?: boolean;
  ownerIds: string[];
  at: number;
}

function createFakePage(url: string, title = 'Title'): FakePage {
  return {
    url: vi.fn(() => url),
    title: vi.fn(async () => title),
    screenshot: vi.fn(async () => Buffer.from('frame')),
    isClosed: vi.fn(() => false),
  };
}

function createEntry(id: string, overrides: Partial<FakeEntry> = {}): FakeEntry {
  return {
    id,
    mode: 'playwright',
    page: createFakePage('https://example.com/'),
    browserId: 'browser-1',
    url: 'https://example.com/',
    title: 'Title',
    lastAccessedAt: new Date(ACCESSED_AT),
    ...overrides,
  };
}

const text = (result: { state: string; bytes?: Uint8Array }) => Buffer.from(result.bytes ?? []).toString();

describe('createSessionView', () => {
  let pages: Map<string, FakeEntry>;
  let crashes: FakeCrash[];
  let touchPage: ReturnType<typeof vi.fn>;
  let recordBrowserActivity: ReturnType<typeof vi.fn>;
  let log: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    pages = new Map();
    crashes = [];
    touchPage = vi.fn();
    recordBrowserActivity = vi.fn();
    log = vi.fn();
  });

  function createViewWithRuntime(lifetime?: AbortSignal) {
    const browsers = new Map([
      ['browser-1', { id: 'browser-1', profileName: 'alice', headless: false, currentPageId: 'page-1' }],
    ]);
    const pageRegistry = {
      get: (id: string) => pages.get(id),
      findByOwner: (ownerId: string) => [...pages.values()].filter((entry) => entry.ownerId === ownerId),
      updateMetadata: async (id: string) => {
        const entry = pages.get(id);
        if (entry?.page) {
          entry.url = entry.page.url();
          entry.title = await entry.page.title();
        }
      },
      touchPage,
    };
    const runtime = {
      pageRegistry,
      browserService: {
        getBrowser: (id: string) => browsers.get(id),
        listRecentCrashes: () => crashes,
        recordBrowserActivity,
      },
      telemetry: { log },
    };
    return {
      view: createSessionView(runtime as unknown as SessionViewDeps, lifetime),
      runtimeId: getRuntimeSuppressionId(pageRegistry),
    };
  }

  it.each(['suppression', 'replacement', 'abort', 'foreign'])('revokes pending JPEG reads on %s', async (reason) => {
    const session = Object.assign(new EventEmitter(), {
      send: vi.fn().mockResolvedValue({}),
      detach: vi.fn().mockResolvedValue(undefined),
    });
    const page = Object.assign(new EventEmitter(), createFakePage('https://example.com'), {
      context: () => ({ newCDPSession: async () => session }),
    });
    const entry = createEntry('stream', { ownerId: OWNER_A, page });
    pages.set(entry.id, entry);
    const lifetime = new AbortController();
    const { view, runtimeId } = createViewWithRuntime(lifetime.signal);
    let read: (() => Uint8Array | undefined) | undefined;
    const controller = new AbortController();
    const done = view.subscribeFrames(OWNER_A, entry.id, controller.signal, (_, access) => {
      read = access;
    });
    try {
      await vi.waitFor(() => expect(session.listenerCount('Page.screencastFrame')).toBe(1));
      session.emit('Page.screencastFrame', { data: Buffer.from('jpeg').toString('base64'), sessionId: 1 });
      await vi.waitFor(() => expect(read?.()).toEqual(new TextEncoder().encode('jpeg')));
      if (reason === 'suppression') suppressCapture(entry.id, undefined, { runtimeId, pageToken: page });
      if (reason === 'replacement') pages.set(entry.id, createEntry(entry.id, { ownerId: OWNER_A }));
      if (reason === 'abort') controller.abort();
      if (reason === 'foreign') entry.ownerId = OWNER_B;
      expect(read?.()).toBeUndefined();
    } finally {
      lifetime.abort();
      await done;
    }
  });

  function createView() {
    return createViewWithRuntime().view;
  }

  it('detaches capture invalidation and rejects new frames on retirement', async () => {
    const controller = new AbortController();
    const page = createFakePage('https://example.com/');
    pages.set('retiring', createEntry('retiring', { ownerId: OWNER_A, page }));
    const { view } = createViewWithRuntime(controller.signal);
    controller.abort();
    await expect(view.fetchFrame(OWNER_A, 'retiring', 'png')).resolves.toEqual({ state: 'closed' });
  });

  it.each(['png', 'jpeg'] as const)('does not share a %s capture with a replacement page', async (format) => {
    const old = createFakePage('https://example.com/old');
    let finish!: (data: Buffer) => void;
    old.screenshot.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    pages.set('reuse', createEntry('reuse', { ownerId: OWNER_A, page: old }));
    const view = createView();
    const pending = view.fetchFrame(OWNER_A, 'reuse', format);
    await vi.waitFor(() => expect(old.screenshot).toHaveBeenCalledOnce());
    pages.set('reuse', createEntry('reuse', { ownerId: OWNER_A }));
    const replacement = view.fetchFrame(OWNER_A, 'reuse', format);
    finish(Buffer.from('private'));
    await expect(pending).resolves.toEqual({ state: 'closed' });
    expect(text(await replacement)).toBe('frame');
  });

  describe('owner', () => {
    it.each([
      ['empty', ''],
      ['too long', 'a'.repeat(129)],
      ['bad characters', 'po session/a'],
    ])('rejects a %s owner', async (_label, owner) => {
      pages.set('page-1', createEntry('page-1', { ownerId: owner }));
      const view = createView();
      expect(await view.listBrowsers(owner)).toBeUndefined();
      expect(await view.fetchFrame(owner, 'page-1', 'jpeg')).toEqual({ state: 'closed' });
    });

    it('accepts a 128 character owner', async () => {
      expect(await createView().listBrowsers('a'.repeat(128))).toEqual([]);
    });
  });

  describe('listBrowsers', () => {
    it('lists only exact owner matches and never unowned pages', async () => {
      pages.set('page-1', createEntry('page-1', { ownerId: OWNER_A }));
      pages.set('page-2', createEntry('page-2', { ownerId: OWNER_B }));
      pages.set('page-3', createEntry('page-3'));

      expect(await createView().listBrowsers(OWNER_A)).toEqual([
        {
          id: 'browser-1',
          profileName: 'alice',
          headless: false,
          pages: [
            {
              id: 'page-1',
              url: 'https://example.com/',
              title: 'Title',
              lastAccessedAt: ACCESSED_AT.getTime(),
              current: true,
            },
          ],
        },
      ]);
    });

    it('leaves out extension pages and browsers with no owned pages', async () => {
      pages.set('page-1', createEntry('page-1', { ownerId: OWNER_A, mode: 'extension', page: undefined }));
      expect(await createView().listBrowsers(OWNER_A)).toEqual([]);
    });

    it('strips query and fragment from the refreshed url', async () => {
      const page = createFakePage('https://example.com/callback?code=secret#token=abc', 'Signed in');
      pages.set('page-1', createEntry('page-1', { ownerId: OWNER_A, page }));

      const browsers = await createView().listBrowsers(OWNER_A);

      expect(browsers![0]!.pages[0]).toMatchObject({ url: 'https://example.com/callback', title: 'Signed in' });
    });

    it('does not count as activity', async () => {
      const entry = createEntry('page-1', { ownerId: OWNER_A });
      pages.set('page-1', entry);

      await createView().listBrowsers(OWNER_A);

      expect(entry.lastAccessedAt.getTime()).toBe(ACCESSED_AT.getTime());
      expect(touchPage).not.toHaveBeenCalled();
      expect(recordBrowserActivity).not.toHaveBeenCalled();
    });

    it('caps a hung metadata refresh at 500 ms', async () => {
      vi.useFakeTimers();
      try {
        const page = createFakePage('https://example.com/new');
        page.title.mockReturnValue(new Promise(() => {}));
        pages.set('page-1', createEntry('page-1', { ownerId: OWNER_A, page }));

        const pending = createView().listBrowsers(OWNER_A);
        await vi.advanceTimersByTimeAsync(500);

        expect((await pending)![0]!.pages[0]!.title).toBe('Title');
      } finally {
        vi.useRealTimers();
      }
    });

    it('includes a recent crash that lists this owner with no pages', async () => {
      crashes = [
        { browserId: 'browser-bob', profileName: 'bob', headless: true, ownerIds: [OWNER_A], at: 1234 },
        { browserId: 'browser-carol', profileName: 'carol', headless: true, ownerIds: [OWNER_B], at: 1234 },
      ];

      expect(await createView().listBrowsers(OWNER_A)).toEqual([
        { id: 'browser-bob', profileName: 'bob', headless: true, crashedAt: 1234, pages: [] },
      ]);
    });

    it('does not mark a relaunched browser as crashed', async () => {
      pages.set('page-1', createEntry('page-1', { ownerId: OWNER_A }));
      crashes = [{ browserId: 'browser-1', profileName: 'alice', headless: false, ownerIds: [OWNER_A], at: 1234 }];

      const browsers = await createView().listBrowsers(OWNER_A);

      expect(browsers).toHaveLength(1);
      expect(browsers![0]).not.toHaveProperty('crashedAt');
    });
  });

  describe('fetchFrame', () => {
    it('returns a jpeg frame with the expected capture options', async () => {
      const page = createFakePage('https://example.com/');
      pages.set('page-1', createEntry('page-1', { ownerId: OWNER_A, page }));

      const frame = await createView().fetchFrame(OWNER_A, 'page-1', 'jpeg');

      expect(frame).toMatchObject({ state: 'ok', contentType: 'image/jpeg' });
      expect(text(frame as { state: string; bytes: Uint8Array })).toBe('frame');
      expect(page.screenshot).toHaveBeenCalledWith({ type: 'jpeg', quality: 60, scale: 'css', timeout: 3000 });
      expect(touchPage).not.toHaveBeenCalled();
      expect(recordBrowserActivity).not.toHaveBeenCalled();
    });

    it('numbers jpeg frames and answers unchanged when the viewer already holds the current one', async () => {
      pages.set('page-1', createEntry('page-1', { ownerId: OWNER_A }));
      const view = createView();

      const first = await view.fetchFrame(OWNER_A, 'page-1', 'jpeg');
      expect(first.state).toBe('ok');
      const seq = (first as { seq: number }).seq;
      expect(Number.isInteger(seq)).toBe(true);

      expect(await view.fetchFrame(OWNER_A, 'page-1', 'jpeg', seq)).toEqual({ state: 'unchanged', seq });
      expect(await view.fetchFrame(OWNER_A, 'page-1', 'jpeg', 0)).toMatchObject({ state: 'ok' });
    });

    it('captures png without a quality option', async () => {
      const page = createFakePage('https://example.com/');
      pages.set('page-1', createEntry('page-1', { ownerId: OWNER_A, page }));

      expect(await createView().fetchFrame(OWNER_A, 'page-1', 'png')).toMatchObject({
        state: 'ok',
        contentType: 'image/png',
      });
      expect(page.screenshot).toHaveBeenCalledWith({ type: 'png', scale: 'css', timeout: 3000 });
    });

    it("answers another owner's page, an unowned page and a missing page alike, without capturing", async () => {
      const page = createFakePage('https://example.com/');
      pages.set('page-1', createEntry('page-1', { ownerId: OWNER_B, page }));
      pages.set('page-2', createEntry('page-2', { page }));
      const view = createView();

      expect(
        await Promise.all([
          view.fetchFrame(OWNER_A, 'page-1', 'jpeg'),
          view.fetchFrame(OWNER_A, 'page-2', 'png'),
          view.fetchFrame(OWNER_A, 'page-9', 'jpeg'),
        ]),
      ).toEqual([{ state: 'closed' }, { state: 'closed' }, { state: 'closed' }]);
      expect(page.screenshot).not.toHaveBeenCalled();
    });

    it('answers an owned extension page with an error', async () => {
      pages.set('page-1', createEntry('page-1', { ownerId: OWNER_A, mode: 'extension', page: undefined }));
      expect(await createView().fetchFrame(OWNER_A, 'page-1', 'jpeg')).toEqual({ state: 'error' });
    });

    it('shares one capture between concurrent callers', async () => {
      const page = createFakePage('https://example.com/');
      let finish: (value: Buffer) => void = () => {};
      page.screenshot.mockReturnValue(
        new Promise<Buffer>((resolve) => {
          finish = resolve;
        }),
      );
      pages.set('page-1', createEntry('page-1', { ownerId: OWNER_A, page }));
      const view = createView();

      const first = view.fetchFrame(OWNER_A, 'page-1', 'png');
      const second = view.fetchFrame(OWNER_A, 'page-1', 'png');
      finish(Buffer.from('shared'));
      const frames = await Promise.all([first, second]);

      expect(page.screenshot).toHaveBeenCalledTimes(1);
      expect(frames.map((frame) => frame.state)).toEqual(['ok', 'ok']);
    });

    it('answers a capture timeout as timeout and keeps the url out of logs', async () => {
      const page = createFakePage('https://example.com/');
      const timeout = new Error('Timeout 3000ms exceeded while capturing https://example.com/secret');
      timeout.name = 'TimeoutError';
      page.screenshot.mockRejectedValue(timeout);
      pages.set('page-1', createEntry('page-1', { ownerId: OWNER_A, page }));

      expect(await createView().fetchFrame(OWNER_A, 'page-1', 'jpeg')).toEqual({ state: 'timeout' });
      expect(JSON.stringify(log.mock.calls)).not.toContain('example.com');
    });

    it('answers a page closed during capture as closed', async () => {
      const page = createFakePage('https://example.com/');
      page.screenshot.mockRejectedValue(new Error('Target closed'));
      page.isClosed.mockReturnValue(true);
      pages.set('page-1', createEntry('page-1', { ownerId: OWNER_A, page }));

      expect(await createView().fetchFrame(OWNER_A, 'page-1', 'jpeg')).toEqual({ state: 'closed' });
    });
  });

  describe('closePage', () => {
    it('closes an owned page', async () => {
      const page = { ...createFakePage('https://example.com/'), close: vi.fn(async () => undefined) };
      pages.set('page-1', createEntry('page-1', { ownerId: OWNER_A, page }));

      expect(await createView().closePage(OWNER_A, 'page-1')).toBe(true);
      expect(page.close).toHaveBeenCalledOnce();
    });

    it('leaves another owner, a missing page and a malformed owner alone', async () => {
      const page = { ...createFakePage('https://example.com/'), close: vi.fn(async () => undefined) };
      pages.set('page-1', createEntry('page-1', { ownerId: OWNER_B, page }));
      const view = createView();

      expect(await view.closePage(OWNER_A, 'page-1')).toBe(false);
      expect(await view.closePage(OWNER_A, 'page-9')).toBe(false);
      expect(await view.closePage('po session/b', 'page-1')).toBe(false);
      expect(page.close).not.toHaveBeenCalled();
    });
  });

  describe('interact', () => {
    function interactivePage(sensitiveFocus = false) {
      return {
        ...createFakePage('https://example.com/'),
        frames: vi.fn(() => [{ evaluate: vi.fn(async () => sensitiveFocus) }]),
        mainFrame: vi.fn(() => undefined),
        on: vi.fn(),
        off: vi.fn(),
        once: vi.fn(),
        viewportSize: vi.fn(() => ({ width: 1000, height: 500 })),
        mouse: {
          click: vi.fn(async () => undefined),
          move: vi.fn(async () => undefined),
          wheel: vi.fn(async () => undefined),
        },
        keyboard: { press: vi.fn(async () => undefined), insertText: vi.fn(async () => undefined) },
        goBack: vi.fn(async () => null),
        goForward: vi.fn(async () => null),
        reload: vi.fn(async () => null),
      };
    }

    it('maps normalized points to the viewport and drives an owned page', async () => {
      const page = interactivePage();
      pages.set('page-1', createEntry('page-1', { ownerId: OWNER_A, page }));
      const view = createView();

      expect(await view.interact(OWNER_A, 'page-1', { kind: 'click', x: 0.5, y: 0.25 })).toEqual({ state: 'ok' });
      expect(page.mouse.click).toHaveBeenCalledWith(500, 125, { clickCount: 1 });
      await view.interact(OWNER_A, 'page-1', { kind: 'dblclick', x: 1, y: 1 });
      expect(page.mouse.click).toHaveBeenLastCalledWith(1000, 500, { clickCount: 2 });
      await view.interact(OWNER_A, 'page-1', { kind: 'wheel', x: 0.1, y: 0.2, deltaX: 0, deltaY: 300 });
      expect(page.mouse.move).toHaveBeenCalledWith(100, 100);
      expect(page.mouse.wheel).toHaveBeenCalledWith(0, 300);
      await view.interact(OWNER_A, 'page-1', { kind: 'key', key: 'Enter' });
      expect(page.keyboard.press).toHaveBeenCalledWith('Enter');
      await view.interact(OWNER_A, 'page-1', { kind: 'type', text: 'hello' });
      expect(page.keyboard.insertText).toHaveBeenCalledWith('hello');
      await view.interact(OWNER_A, 'page-1', { kind: 'back' });
      await view.interact(OWNER_A, 'page-1', { kind: 'reload' });
      expect(page.goBack).toHaveBeenCalledOnce();
      expect(page.reload).toHaveBeenCalledOnce();
    });

    it('answers closed for another owner, a missing page and a malformed owner', async () => {
      const page = interactivePage();
      pages.set('page-1', createEntry('page-1', { ownerId: OWNER_B, page }));
      const view = createView();
      const click = { kind: 'click', x: 0.5, y: 0.5 } as const;

      expect(await view.interact(OWNER_A, 'page-1', click)).toEqual({ state: 'closed' });
      expect(await view.interact(OWNER_A, 'page-9', click)).toEqual({ state: 'closed' });
      expect(await view.interact('po session/b', 'page-1', click)).toEqual({ state: 'closed' });
      expect(page.mouse.click).not.toHaveBeenCalled();
    });

    it('refuses extension pages, sensitive-locked pages and out-of-bounds input', async () => {
      const page = interactivePage();
      pages.set('ext', createEntry('ext', { ownerId: OWNER_A, mode: 'extension', page: undefined }));
      pages.set('locked', createEntry('locked', { ownerId: OWNER_A, page }));
      pages.set('page-1', createEntry('page-1', { ownerId: OWNER_A, page }));
      const { view, runtimeId } = createViewWithRuntime();
      suppressCapture('locked', undefined, { runtimeId, pageToken: page });

      expect(await view.interact(OWNER_A, 'ext', { kind: 'reload' })).toEqual({ state: 'unsupported' });
      expect(await view.interact(OWNER_A, 'locked', { kind: 'type', text: 'secret' })).toEqual({ state: 'locked' });
      expect(await view.interact(OWNER_A, 'page-1', { kind: 'click', x: 1.5, y: 0 })).toEqual({ state: 'invalid' });
      expect(await view.interact(OWNER_A, 'page-1', { kind: 'key', key: 'Meta+Q' })).toEqual({ state: 'invalid' });
      expect(await view.interact(OWNER_A, 'page-1', { kind: 'type', text: '' })).toEqual({ state: 'invalid' });
      expect(page.keyboard.insertText).not.toHaveBeenCalled();
      expect(page.keyboard.press).not.toHaveBeenCalled();
      expect(page.mouse.click).not.toHaveBeenCalled();
    });

    it('locks instead of typing into a focused password or code field', async () => {
      const page = interactivePage(true);
      pages.set('pw', createEntry('pw', { ownerId: OWNER_A, page }));
      const view = createView();

      expect(await view.interact(OWNER_A, 'pw', { kind: 'type', text: 'hunter2' })).toEqual({ state: 'locked' });
      expect(page.keyboard.insertText).not.toHaveBeenCalled();
      expect(await view.interact(OWNER_A, 'pw', { kind: 'click', x: 0.5, y: 0.5 })).toEqual({ state: 'locked' });
      expect(await view.fetchFrame(OWNER_A, 'pw', 'jpeg')).toEqual({ state: 'error' });
    });

    it('logs a failed action without the typed text', async () => {
      const page = interactivePage();
      page.keyboard.insertText.mockRejectedValueOnce(new Error('boom https://secret.example/'));
      pages.set('page-1', createEntry('page-1', { ownerId: OWNER_A, page }));

      expect(await createView().interact(OWNER_A, 'page-1', { kind: 'type', text: 'hunter2' })).toEqual({
        state: 'error',
      });
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/hunter2|secret\.example/u);
    });

    it('isolates suppression across runtimes and replaced page tokens', async () => {
      const pageA = interactivePage();
      const pageB = interactivePage();
      pages.set('iso-page', createEntry('iso-page', { ownerId: OWNER_A, page: pageA }));
      const { view, runtimeId } = createViewWithRuntime();

      suppressCapture('iso-page', undefined, { runtimeId: 'other-runtime', generation: 1, pageToken: pageA });
      expect(await view.fetchFrame(OWNER_A, 'iso-page', 'jpeg')).toMatchObject({ state: 'ok' });
      expect(await view.interact(OWNER_A, 'iso-page', { kind: 'click', x: 0.5, y: 0.5 })).toEqual({ state: 'ok' });

      suppressCapture('iso-page', undefined, { runtimeId, generation: 1, pageToken: pageA });
      expect(await view.fetchFrame(OWNER_A, 'iso-page', 'jpeg')).toEqual({ state: 'error' });

      pages.set('iso-page', createEntry('iso-page', { ownerId: OWNER_A, page: pageB }));
      expect(await view.fetchFrame(OWNER_A, 'iso-page', 'jpeg')).toMatchObject({ state: 'ok' });
      expect(await view.interact(OWNER_A, 'iso-page', { kind: 'click', x: 0.5, y: 0.5 })).toEqual({ state: 'ok' });
    });

    it('invalidates in-flight png and jpeg captures immediately on suppression entry', async () => {
      const pngPage = createFakePage('https://example.com/');
      let resolvePng!: (buf: Buffer) => void;
      pngPage.screenshot.mockImplementationOnce(() => new Promise<Buffer>((resolve) => (resolvePng = resolve)));
      pages.set('inflight-png', createEntry('inflight-png', { ownerId: OWNER_A, page: pngPage }));

      const { view, runtimeId } = createViewWithRuntime();
      const pngPromise = view.fetchFrame(OWNER_A, 'inflight-png', 'png');
      suppressCapture('inflight-png', undefined, { runtimeId, generation: 1, pageToken: pngPage });
      resolvePng(Buffer.from('secret-png'));
      expect(await pngPromise).toEqual({ state: 'error' });

      const jpegPage = createFakePage('https://example.com/');
      let resolveJpeg!: (buf: Buffer) => void;
      jpegPage.screenshot.mockImplementationOnce(() => new Promise<Buffer>((resolve) => (resolveJpeg = resolve)));
      pages.set('inflight-jpeg', createEntry('inflight-jpeg', { ownerId: OWNER_A, page: jpegPage }));

      const jpegPromise = view.fetchFrame(OWNER_A, 'inflight-jpeg', 'jpeg');
      await vi.waitFor(() => expect(resolveJpeg).toBeTypeOf('function'));
      suppressCapture('inflight-jpeg', undefined, { runtimeId, generation: 1, pageToken: jpegPage });
      resolveJpeg(Buffer.from('secret-jpeg'));
      expect(await jpegPromise).toEqual({ state: 'error' });
    });
  });
});
