import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ensureConsoleMonitoring,
  forgetConsoleMonitor,
  forgetNetworkCapture,
  getNetworkRequestHandler,
  listNetworkRequestsHandler,
} from '../../src/extension/tools/handlers/state.js';

describe('ensureConsoleMonitoring', () => {
  const originalChrome = globalThis.chrome;

  afterEach(() => {
    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = originalChrome;
  });

  it('injects once per document and again after navigation', async () => {
    const executeScript = vi.fn(async () => []);
    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      scripting: { executeScript },
    } as unknown as typeof globalThis.chrome;

    for (let i = 0; i < 10; i++) await ensureConsoleMonitoring(404);
    expect(executeScript).toHaveBeenCalledTimes(1);

    forgetConsoleMonitor(404);
    await ensureConsoleMonitoring(404);
    expect(executeScript).toHaveBeenCalledTimes(2);
  });
});

type DebuggerListener = (source: chrome.debugger.Debuggee, eventName: string, params?: Record<string, unknown>) => void;
type Result = Awaited<ReturnType<typeof listNetworkRequestsHandler>>;
type Json = Record<string, unknown>;

const ORIGIN = 'https://app.example.test';
const PAGE_URL = `${ORIGIN}/competitive-analysis/content-gap?target=example.com`;
const DEFAULT_BODY_LIMIT = 64 * 1024;

describe('network response body capture', () => {
  let originalChrome: typeof globalThis.chrome | undefined;
  let listeners: Set<DebuggerListener>;
  let attach: ReturnType<typeof vi.fn>;
  let detach: ReturnType<typeof vi.fn>;
  let sendCommand: ReturnType<typeof vi.fn>;
  let bodies: Map<string, { body: string; base64Encoded: boolean }>;
  let tabUrl: string;
  let nextTab = 900;
  let tab: number;

  const parse = (result: Result): Json => JSON.parse((result.content[0] as { text: string }).text) as Json;
  const text = (result: Result): string => (result.content[0] as { text: string }).text;
  const bodyCalls = (): number => sendCommand.mock.calls.filter((call) => call[1] === 'Network.getResponseBody').length;

  function emit(tabId: number, eventName: string, params: Json): void {
    for (const listener of listeners) listener({ tabId }, eventName, params);
  }

  function request(id: string, url: string, extra: Json = {}, method = 'GET', type = 'XHR'): void {
    emit(tab, 'Network.requestWillBeSent', { requestId: id, type, request: { url, method }, ...extra });
  }

  function respond(id: string, mimeType = 'application/json', status = 200): void {
    emit(tab, 'Network.responseReceived', { requestId: id, type: 'XHR', response: { url: '', status, mimeType } });
  }

  function data(id: string, length: number): void {
    emit(tab, 'Network.dataReceived', { requestId: id, dataLength: length, encodedDataLength: length });
  }

  function finish(id: string, encodedDataLength: number): void {
    emit(tab, 'Network.loadingFinished', { requestId: id, encodedDataLength });
  }

  /** One selected JSON response, start to finish, whose body Chrome will hand back. */
  function complete(id: string, path: string, body: string, mimeType = 'application/json'): void {
    bodies.set(id, { body, base64Encoded: false });
    const length = new TextEncoder().encode(body).length;
    request(id, `${ORIGIN}${path}`);
    respond(id, mimeType);
    data(id, length);
    finish(id, length);
  }

  const arm = (pattern = '/v3/', extra: Json = {}): Promise<Result> =>
    listNetworkRequestsHandler(
      { pageId: 'page-1', captureResponseBodies: true, urlPattern: pattern, ...extra },
      {} as never,
      tab,
    );
  const list = (): Promise<Result> => listNetworkRequestsHandler({ pageId: 'page-1' }, {} as never, tab);
  const stop = (captureId?: string): Promise<Result> =>
    listNetworkRequestsHandler(
      { pageId: 'page-1', captureResponseBodies: false, ...(captureId === undefined ? {} : { captureId }) },
      {} as never,
      tab,
    );
  const get = (requestId: string, includeResponseBody = false): Promise<Result> =>
    getNetworkRequestHandler({ pageId: 'page-1', requestId, includeResponseBody }, {} as never, tab);

  async function read(requestId: string): Promise<Json> {
    let latest: Json = {};
    await vi.waitFor(async () => {
      latest = parse(await get(requestId, true));
      expect((latest.responseBody as Json).outcome).not.toBe('pending');
    });
    return latest.responseBody as Json;
  }

  beforeEach(() => {
    originalChrome = globalThis.chrome;
    listeners = new Set();
    bodies = new Map();
    tabUrl = PAGE_URL;
    attach = vi.fn(async () => {});
    detach = vi.fn(async () => {});
    sendCommand = vi.fn(async (_target: chrome.debugger.Debuggee, method: string, params?: Json) => {
      if (method !== 'Network.getResponseBody') return {};
      const found = bodies.get(String(params?.requestId));
      if (!found) throw new Error('No resource with given identifier found');
      return found;
    });
    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      tabs: { get: vi.fn(async () => ({ url: tabUrl })) },
      debugger: {
        attach,
        detach,
        sendCommand,
        onEvent: {
          addListener: vi.fn((listener: DebuggerListener) => listeners.add(listener)),
          removeListener: vi.fn((listener: DebuggerListener) => listeners.delete(listener)),
        },
      },
    } as unknown as typeof globalThis.chrome;
    nextTab += 1;
    tab = nextTab;
  });

  afterEach(async () => {
    vi.useRealTimers();
    await forgetNetworkCapture(tab);
    if (originalChrome) {
      (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = originalChrome;
    } else {
      delete (globalThis as Partial<typeof globalThis> & { chrome?: typeof globalThis.chrome }).chrome;
    }
  });

  it('refuses to arm without a tab, a prefix on the page origin, or an http page', async () => {
    const noTab = await listNetworkRequestsHandler({ captureResponseBodies: true, urlPattern: '/v3/' }, {} as never);
    expect(noTab.isError).toBe(true);

    const missing = await listNetworkRequestsHandler({ captureResponseBodies: true }, {} as never, tab);
    expect(missing.isError).toBe(true);

    for (const pattern of [
      'v3',
      '/',
      '/v3/../admin',
      '/v3/?token=1',
      '/v3/#frag',
      'https://other.example.test/v3/',
      'ftp://app.example.test/v3/',
      `${ORIGIN}/v3/?x=1`,
    ]) {
      const refused = await arm(pattern);
      expect(refused.isError, pattern).toBe(true);
    }

    for (const url of ['chrome://settings/', 'not a url']) {
      tabUrl = url;
      expect((await arm('/v3/')).isError, url).toBe(true);
    }
    expect(attach).not.toHaveBeenCalled();
  });

  it('arms with a path prefix or an absolute prefix on the page origin and reports the capture', async () => {
    const armed = parse(await arm('/v3/', { maxResponseBodyBytes: 5_000_000 }));

    expect(armed.capture).toMatchObject({
      active: true,
      origin: ORIGIN,
      urlPattern: '/v3/',
      maxResponseBodyBytes: 1024 * 1024,
      generation: 0,
    });
    expect(armed.captured).toEqual([]);
    expect(attach).toHaveBeenCalledOnce();
    expect(sendCommand).toHaveBeenCalledWith({ tabId: tab }, 'Network.enable', {});
    expect(sendCommand).toHaveBeenCalledWith({ tabId: tab }, 'Page.enable', {});

    const absolute = parse(await arm(`${ORIGIN}/v3/site-explorer`));
    expect(absolute.capture).toMatchObject({
      active: true,
      urlPattern: '/v3/site-explorer',
      maxResponseBodyBytes: DEFAULT_BODY_LIMIT,
    });
  });

  it('leaves an ordinary listing exactly as it was when capture is not armed', async () => {
    const listed = parse(await list());

    expect(listed).toEqual({ pageId: 'page-1', requestCount: 0, requests: [] });
    expect(listeners.size).toBe(0);
    expect(attach).not.toHaveBeenCalled();
  });

  it('reads a selected JSON response once, after it finishes, and shows it only on request', async () => {
    await arm('/v3/');
    const body = '{"rows":[{"keyword":"linear alternative"}]}';
    complete('r1', '/v3/report?limit=5', body);

    const listed = parse(await list());
    expect(listed.captured).toEqual([
      expect.objectContaining({
        id: 'cap-1',
        method: 'GET',
        resourceType: 'XHR',
        status: 200,
        mimeType: 'application/json',
      }),
    ]);
    expect(JSON.stringify(listed.captured)).not.toContain('linear alternative');

    expect(parse(await get('cap-1')).responseBody).toBeUndefined();
    expect(await read('cap-1')).toEqual({ outcome: 'ok', bytes: new TextEncoder().encode(body).length, text: body });
    await get('cap-1', true);
    expect(bodyCalls()).toBe(1);
    expect(sendCommand).toHaveBeenCalledWith({ tabId: tab }, 'Network.getResponseBody', { requestId: 'r1' });
  });

  it('never returns request headers, cookies or post data for a captured response', async () => {
    await arm('/v3/');
    complete('r1', '/v3/report', '{"ok":true}');
    await read('cap-1');

    const entry = text(await get('cap-1', true));
    for (const word of ['headers', 'cookie', 'authorization', 'postData'])
      expect(entry.toLowerCase()).not.toContain(word.toLowerCase());
  });

  it('ignores every request it was not asked to capture', async () => {
    await arm('/v3/');

    request('other-origin', 'https://elsewhere.example.test/v3/report');
    request('other-path', `${ORIGIN}/v4/report`);
    request('script', `${ORIGIN}/v3/app.js`, {}, 'GET', 'Script');
    request('preflight', `${ORIGIN}/v3/report`, {}, 'OPTIONS');
    request('credential', `${ORIGIN}/v3/auth/refresh`);
    request('oauth', `${ORIGIN}/v3/oauth2/token`);
    request('relative', 'not a url');
    for (const id of ['other-origin', 'other-path', 'script', 'preflight', 'credential', 'oauth', 'relative']) {
      respond(id);
      data(id, 7);
      finish(id, 7);
    }

    expect(parse(await list()).captured).toEqual([]);
    expect(bodyCalls()).toBe(0);
  });

  it('keeps identical concurrent requests apart by their CDP id', async () => {
    await arm('/v3/');
    complete('a', '/v3/report', '{"which":"first"}');
    complete('b', '/v3/report', '{"which":"second"}');

    expect(parse(await list()).captured).toHaveLength(2);
    expect((await read('cap-1')).text).toBe('{"which":"first"}');
    expect((await read('cap-2')).text).toBe('{"which":"second"}');
  });

  it('closes a redirected hop and follows the next one', async () => {
    await arm('/v3/');
    request('r', `${ORIGIN}/v3/old`);
    request('r', `${ORIGIN}/v3/new`, { redirectResponse: { url: `${ORIGIN}/v3/old`, status: 302 } });
    bodies.set('r', { body: '{"moved":true}', base64Encoded: false });
    respond('r');
    data('r', 14);
    finish('r', 14);

    expect((await read('cap-1')).reason).toBe('The request was redirected');
    expect(parse(await get('cap-1')).state).toBe('redirected');
    expect((await read('cap-2')).text).toBe('{"moved":true}');
  });

  it('reports a response as pending until it finishes and a failed request as unavailable', async () => {
    await arm('/v3/');
    request('slow', `${ORIGIN}/v3/slow`);
    respond('slow');
    expect(parse(await get('cap-1', true)).responseBody).toEqual({ outcome: 'pending' });

    request('broken', `${ORIGIN}/v3/broken`);
    emit(tab, 'Network.loadingFailed', { requestId: 'broken', errorText: 'net::ERR_ABORTED', canceled: true });
    expect(parse(await get('cap-2', true))).toMatchObject({
      state: 'failed',
      responseBody: { outcome: 'unavailable', reason: 'The request failed' },
    });
    expect(bodyCalls()).toBe(0);
  });

  it('refuses a body it cannot verify as small JSON text, and never fetches one it knows is too large', async () => {
    await arm('/v3/');

    request('html', `${ORIGIN}/v3/page`);
    respond('html', 'text/html');
    data('html', 10);
    finish('html', 10);
    expect(await read('cap-1')).toMatchObject({ outcome: 'unsupported' });

    bodies.set('binary', { body: 'AAEC', base64Encoded: true });
    request('binary', `${ORIGIN}/v3/binary`);
    respond('binary');
    data('binary', 4);
    finish('binary', 4);
    expect(await read('cap-2')).toMatchObject({ outcome: 'unsupported', reason: expect.stringContaining('binary') });

    bodies.set('text', { body: 'not json', base64Encoded: false });
    request('text', `${ORIGIN}/v3/text`);
    respond('text');
    data('text', 8);
    finish('text', 8);
    expect(await read('cap-3')).toMatchObject({ outcome: 'unsupported', reason: expect.stringContaining('JSON') });

    bodies.set('empty', { body: '', base64Encoded: false });
    request('empty', `${ORIGIN}/v3/empty`);
    respond('empty', 'application/json', 204);
    data('empty', 0);
    finish('empty', 0);
    expect(await read('cap-4')).toMatchObject({ outcome: 'unsupported', reason: expect.stringContaining('empty') });
    expect(bodyCalls()).toBe(2);

    request('big', `${ORIGIN}/v3/big`);
    respond('big');
    data('big', DEFAULT_BODY_LIMIT);
    data('big', 1);
    finish('big', 100);
    expect(await read('cap-5')).toEqual({
      outcome: 'tooLarge',
      bytes: DEFAULT_BODY_LIMIT + 1,
      limit: DEFAULT_BODY_LIMIT,
    });

    request('compressed', `${ORIGIN}/v3/compressed`);
    respond('compressed');
    data('compressed', 10);
    finish('compressed', DEFAULT_BODY_LIMIT + 1);
    expect(await read('cap-6')).toMatchObject({ outcome: 'tooLarge', limit: DEFAULT_BODY_LIMIT });
    expect(bodyCalls()).toBe(2);
  });

  it('fails closed when Chrome gives no size evidence, or the body is bigger than the evidence said', async () => {
    await arm('/v3/', { maxResponseBodyBytes: 10 });

    bodies.set('cached', { body: '{"a":1}', base64Encoded: false });
    request('cached', `${ORIGIN}/v3/cached`);
    respond('cached');
    finish('cached', 0);
    expect(await read('cap-1')).toMatchObject({ outcome: 'unavailable', reason: expect.stringContaining('size') });
    expect(bodyCalls()).toBe(0);

    bodies.set('liar', { body: '{"padding":"0123456789"}', base64Encoded: false });
    request('liar', `${ORIGIN}/v3/liar`);
    respond('liar');
    data('liar', 5);
    finish('liar', 5);
    expect(await read('cap-2')).toMatchObject({ outcome: 'tooLarge', limit: 10 });

    request('gone', `${ORIGIN}/v3/gone`);
    respond('gone');
    data('gone', 5);
    finish('gone', 5);
    expect(await read('cap-3')).toMatchObject({ outcome: 'unavailable', reason: 'Chrome could not return the body' });
  });

  it('redacts secret-looking keys and query values and keeps the rest', async () => {
    await arm('/v3/');
    bodies.set('r', {
      body: JSON.stringify({
        access_token: 'abc',
        user: { password: 'p', name: 'Ana' },
        items: [{ apiKey: 'k', v: 1 }],
        count: 2,
      }),
      base64Encoded: false,
    });
    request('r', `${ORIGIN}/v3/report?api_key=zzz&limit=5#frag`);
    respond('r');
    data('r', 100);
    finish('r', 100);

    const body = await read('cap-1');
    expect(JSON.parse(body.text as string)).toEqual({
      access_token: '[redacted]',
      user: { password: '[redacted]', name: 'Ana' },
      items: [{ apiKey: '[redacted]', v: 1 }],
      count: 2,
    });
    expect(parse(await get('cap-1')).url as string).toBe(`${ORIGIN}/v3/report?api_key=redacted&limit=5`);
  });

  it('keeps at most 50 entries and 4 MiB of bodies, dropping the oldest first', async () => {
    await arm('/v3/');
    for (let i = 1; i <= 51; i += 1) complete(`r${i}`, `/v3/n${i}`, '{"a":1}');
    const captured = parse(await list()).captured as Json[];
    expect(captured).toHaveLength(50);
    expect(captured[0]?.id).toBe('cap-2');
    expect((await get('cap-1')).isError).toBe(true);

    await arm('/v3/', { maxResponseBodyBytes: 1024 * 1024 });
    // An entry that holds no body is passed over, not counted, when bodies are dropped.
    request('page', `${ORIGIN}/v3/page`);
    respond('page', 'text/html');
    data('page', 10);
    finish('page', 10);
    const big = `{"d":"${'x'.repeat(900_000)}"}`;
    for (let i = 1; i <= 5; i += 1) complete(`b${i}`, `/v3/big${i}`, big);
    // The first capture issued cap-1 to cap-51, so this one continues at cap-52 for the page and cap-53 to cap-57.
    await read('cap-57');
    expect(await read('cap-53')).toMatchObject({ outcome: 'unavailable', reason: expect.stringContaining('evicted') });
    expect(await read('cap-57')).toMatchObject({ outcome: 'ok' });
    expect(await read('cap-52')).toMatchObject({ outcome: 'unsupported' });
  });

  it('replaces JSON nested deeper than 64 levels instead of walking it', async () => {
    await arm('/v3/');
    const deep = `${'['.repeat(70)}1${']'.repeat(70)}`;
    complete('r1', '/v3/deep', deep);

    const body = await read('cap-1');

    expect(body).toMatchObject({ outcome: 'ok' });
    expect(body.text as string).toContain('"[redacted]"');
    expect(body.text as string).not.toContain('1');
  });

  it('stops, clears and releases the debugger when asked', async () => {
    await arm('/v3/');
    complete('r1', '/v3/report', '{"ok":true}');
    await read('cap-1');

    const stopped = parse(
      await listNetworkRequestsHandler({ pageId: 'page-1', captureResponseBodies: false }, {} as never, tab),
    );

    expect(stopped.capture).toEqual({ active: false });
    expect(listeners.size).toBe(0);
    expect(detach).toHaveBeenCalledOnce();
    expect((await get('cap-1', true)).isError).toBe(true);
    emit(tab, 'Network.loadingFinished', { requestId: 'r1', encodedDataLength: 1 });
    expect(bodyCalls()).toBe(1);
  });

  it('stops when the tab closes or Chrome detaches the debugger', async () => {
    await arm('/v3/');
    expect(listeners.size).toBe(1);

    await forgetNetworkCapture(tab);

    expect(listeners.size).toBe(0);
    expect((await get('cap-1')).isError).toBe(true);
    await forgetNetworkCapture(tab);
  });

  it('stops by itself after ten minutes', async () => {
    vi.useFakeTimers();
    await arm('/v3/');

    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
    expect(listeners.size).toBe(1);
    await vi.advanceTimersByTimeAsync(2);

    expect(listeners.size).toBe(0);
    expect(detach).toHaveBeenCalledOnce();
  });

  it('replaces an earlier capture when armed again and drops its entries', async () => {
    await arm('/v3/');
    complete('r1', '/v3/report', '{"ok":true}');
    await read('cap-1');

    const again = parse(await arm('/v4/'));

    expect(again.captured).toEqual([]);
    expect(again.capture).toMatchObject({ urlPattern: '/v4/' });
    expect(listeners.size).toBe(1);
    expect((await get('cap-1', true)).isError).toBe(true);
  });

  it('never issues a cap id twice on a tab, so an old handle cannot name a later response', async () => {
    await arm('/v3/');
    complete('r1', '/v3/report', '{"old":true}');
    await read('cap-1');

    await arm('/v3/');
    complete('r2', '/v3/report', '{"new":true}');
    expect(parse(await list()).captured).toEqual([expect.objectContaining({ id: 'cap-2' })]);
    expect((await get('cap-1')).isError).toBe(true);

    await stop();
    await arm('/v3/');
    complete('r3', '/v3/report', '{"newest":true}');
    expect(parse(await list()).captured).toEqual([expect.objectContaining({ id: 'cap-3' })]);
    expect((await get('cap-2')).isError).toBe(true);
  });

  it('names each capture and stops only the capture a caller names', async () => {
    expect(parse(await arm('/v3/')).capture).toMatchObject({ captureId: expect.stringMatching(/^[0-9a-f-]{36}$/u) });

    expect(parse(await arm('/v3/', { captureId: 'run-a-capture-1' })).capture).toMatchObject({
      captureId: 'run-a-capture-1',
    });
    expect(parse(await arm('/v3/', { captureId: 'run-b-capture-1' })).capture).toMatchObject({
      captureId: 'run-b-capture-1',
    });
    complete('r1', '/v3/report', '{"b":1}');
    await read('cap-1');

    // A late stop from the run that armed the replaced capture finds another capture and leaves it alone.
    const stale = parse(await stop('run-a-capture-1'));
    expect(stale.capture).toMatchObject({ active: true, captureId: 'run-b-capture-1' });
    expect(listeners.size).toBe(1);
    expect(parse(await get('cap-1', true)).responseBody).toMatchObject({ outcome: 'ok' });

    expect(parse(await stop('run-b-capture-1')).capture).toEqual({ active: false });
    expect(listeners.size).toBe(0);
    expect((await get('cap-1')).isError).toBe(true);
  });

  it('stops whatever is armed when no capture is named, and refuses a malformed capture id', async () => {
    await arm('/v3/', { captureId: 'run-a-capture-1' });
    expect(parse(await stop()).capture).toEqual({ active: false });
    expect(listeners.size).toBe(0);

    attach.mockClear();
    for (const captureId of ['short', 'has a space in it', 'x'.repeat(65), 7]) {
      expect((await arm('/v3/', { captureId })).isError, String(captureId)).toBe(true);
    }
    expect(attach).not.toHaveBeenCalled();

    // A guard that is not a string never matches, so it fails closed instead of stopping the capture.
    await arm('/v3/');
    expect(parse(await stop(7 as never)).capture).toMatchObject({ active: true });
    expect(listeners.size).toBe(1);
  });

  it('clears captured entries on a same-origin page load and stops on a cross-origin one', async () => {
    await arm('/v3/');
    complete('r1', '/v3/report', '{"ok":true}');
    await read('cap-1');

    emit(tab, 'Page.frameNavigated', { frame: { id: 'child', parentId: 'top', url: 'https://ads.example.test/x' } });
    expect(parse(await list()).captured).toHaveLength(1);

    emit(tab, 'Page.frameNavigated', { frame: { id: 'top', url: `${ORIGIN}/competitive-analysis/link-intersect` } });
    const cleared = parse(await list());
    expect(cleared.captured).toEqual([]);
    expect(cleared.capture).toMatchObject({ active: true, generation: 1 });
    expect((await get('cap-1')).isError).toBe(true);

    complete('r2', '/v3/report', '{"ok":2}');
    expect(parse(await list()).captured).toEqual([expect.objectContaining({ id: 'cap-2' })]);

    emit(tab, 'Page.frameNavigated', { frame: { id: 'top', url: 'https://elsewhere.example.test/' } });
    expect(listeners.size).toBe(0);
    expect(parse(await list())).not.toHaveProperty('capture');
  });

  /** Makes Chrome hold back the body of one request until the returned function lets it go. */
  function holdBody(body: string): () => Promise<void> {
    let release: () => void = () => {};
    sendCommand.mockImplementation(async (_target: chrome.debugger.Debuggee, method: string) => {
      if (method !== 'Network.getResponseBody') return {};
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { body, base64Encoded: false };
    });
    return async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
  }

  it('drops a body that was still being read when the page was cleared, and counts none of its bytes', async () => {
    await arm('/v3/', { maxResponseBodyBytes: 1024 * 1024 });
    const big = `{"d":"${'x'.repeat(900_000)}"}`;
    const letGo = holdBody(big);
    request('slow', `${ORIGIN}/v3/slow`);
    respond('slow');
    data('slow', big.length);
    finish('slow', big.length);

    emit(tab, 'Page.frameNavigated', { frame: { id: 'top', url: `${ORIGIN}/elsewhere` } });
    await letGo();

    expect(parse(await list()).captured).toEqual([]);
    expect(listeners.size).toBe(1);
    sendCommand.mockImplementation(async (_target: chrome.debugger.Debuggee, method: string, params?: Json) => {
      if (method !== 'Network.getResponseBody') return {};
      return bodies.get(String(params?.requestId));
    });
    // Four fresh bodies fit in 4 MiB; they would not if the stale 900 KB body had been counted.
    for (let i = 1; i <= 4; i += 1) complete(`n${i}`, `/v3/n${i}`, big);
    await read('cap-5');
    for (const id of ['cap-2', 'cap-3', 'cap-4', 'cap-5']) expect(await read(id)).toMatchObject({ outcome: 'ok' });
  });

  it('drops a body that finishes after the capture was stopped and armed again', async () => {
    await arm('/v3/');
    const letGo = holdBody('{"late":true}');
    request('slow', `${ORIGIN}/v3/slow`);
    respond('slow');
    data('slow', 13);
    finish('slow', 13);

    await arm('/v3/');
    await letGo();

    expect(parse(await list()).captured).toEqual([]);
    expect((await get('cap-1', true)).isError).toBe(true);
  });

  it('reports why arming failed: an unreadable page, or Chrome refusing to start the capture', async () => {
    const tabs = globalThis.chrome.tabs as unknown as { get: ReturnType<typeof vi.fn> };
    tabs.get.mockRejectedValueOnce(new Error('No tab'));
    expect((await arm('/v3/')).isError).toBe(true);
    expect(attach).not.toHaveBeenCalled();

    sendCommand.mockRejectedValueOnce(new Error('Debugger is already attached to this tab'));
    const refused = await arm('/v3/');

    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain('already attached');
    expect(listeners.size).toBe(0);
    expect(detach).toHaveBeenCalledOnce();
    expect((await get('cap-1')).isError).toBe(true);
    sendCommand.mockRejectedValueOnce('not an error');
    expect(text(await arm('/v3/'))).toBe('Response capture could not start');
  });

  it('ends an expired capture on the next read even when its timer has not run', async () => {
    vi.useFakeTimers();
    await arm('/v3/');
    complete('r1', '/v3/report', '{"ok":true}');
    await read('cap-1');

    vi.setSystemTime(Date.now() + 10 * 60_000 + 1);

    expect((await get('cap-1', true)).isError).toBe(true);
    expect(parse(await list())).not.toHaveProperty('capture');
    expect(listeners.size).toBe(0);
    expect(detach).toHaveBeenCalledOnce();
  });

  it('ignores events it cannot place and stops on a page load whose address it cannot read', async () => {
    await arm('/v3/');

    emit(tab, 'Network.dataReceived', { dataLength: 5 });
    emit(tab, 'Network.loadingFinished', { requestId: 'never-seen', encodedDataLength: 5 });
    emit(tab, 'Page.frameNavigated', {});
    expect(listeners.size).toBe(1);
    expect(parse(await list()).captured).toEqual([]);

    emit(tab, 'Page.frameNavigated', { frame: { id: 'top', url: 'not a url' } });
    expect(listeners.size).toBe(0);
  });

  it('ignores events from other tabs', async () => {
    await arm('/v3/');

    emit(tab + 1, 'Network.requestWillBeSent', {
      requestId: 'x',
      type: 'XHR',
      request: { url: `${ORIGIN}/v3/report`, method: 'GET' },
    });

    expect(parse(await list()).captured).toEqual([]);
  });

  it('refuses a body for a request that was not captured, and an unknown captured id', async () => {
    const notCaptured = await get('req-1', true);
    expect(notCaptured.isError).toBe(true);
    expect(text(notCaptured)).toContain('cap-');

    await arm('/v3/');
    expect((await get('cap-9', true)).isError).toBe(true);
  });
});

describe('network request monitor without capture', () => {
  it('lists and reads webRequest entries exactly as before, and a closed tab also ends a capture', async () => {
    const original = globalThis.chrome;
    const hooks: Record<string, (details: Json) => void> = {};
    const hook = (name: string) => ({
      addListener: vi.fn((callback: (details: Json) => void) => {
        hooks[name] = callback;
      }),
    });
    let removed: (tabId: number) => void = () => {};
    const listeners = new Set<DebuggerListener>();
    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      webRequest: {
        onBeforeRequest: hook('before'),
        onSendHeaders: hook('headers'),
        onCompleted: hook('completed'),
        onErrorOccurred: hook('failed'),
      },
      tabs: {
        onRemoved: {
          addListener: vi.fn((callback: (tabId: number) => void) => {
            removed = callback;
          }),
        },
        get: vi.fn(async () => ({ url: PAGE_URL })),
      },
      debugger: {
        attach: vi.fn(async () => {}),
        detach: vi.fn(async () => {}),
        sendCommand: vi.fn(async () => ({})),
        onEvent: {
          addListener: vi.fn((listener: DebuggerListener) => listeners.add(listener)),
          removeListener: vi.fn((listener: DebuggerListener) => listeners.delete(listener)),
        },
      },
    } as unknown as typeof globalThis.chrome;

    try {
      vi.resetModules();
      const monitor = await import('../../src/extension/tools/handlers/state.js');
      const tabId = 777;
      const start = Date.parse('2026-10-31T00:00:00Z');
      const url = `${ORIGIN}/v3/report`;
      hooks.before?.({ tabId, requestId: 'w1', url, method: 'GET', type: 'xmlhttprequest', timeStamp: start });
      hooks.headers?.({ tabId, requestId: 'w1', requestHeaders: [{ name: 'Accept', value: 'application/json' }] });
      hooks.completed?.({
        tabId,
        requestId: 'w1',
        statusCode: 200,
        statusLine: 'HTTP/1.1 200 OK',
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }],
        timeStamp: start + 25,
      });
      const expected = {
        id: 'req-1',
        url,
        method: 'GET',
        resourceType: 'xmlhttprequest',
        headers: { Accept: 'application/json' },
        timestamp: '2026-10-31T00:00:00.000Z',
        response: {
          status: 200,
          statusText: 'HTTP/1.1 200 OK',
          headers: { 'Content-Type': 'application/json' },
          timing: 25,
        },
      };
      const parseJson = (result: Result): Json => JSON.parse((result.content[0] as { text: string }).text) as Json;

      const listed = await monitor.listNetworkRequestsHandler({ pageId: 'page-1' }, {} as never, tabId);
      expect(parseJson(listed)).toEqual({ pageId: 'page-1', requestCount: 1, requests: [expected] });
      for (const flags of [{}, { includeResponseBody: false }]) {
        const read = await monitor.getNetworkRequestHandler(
          { pageId: 'page-1', requestId: 'req-1', ...flags },
          {} as never,
          tabId,
        );
        expect(parseJson(read)).toEqual(expected);
      }
      const refused = await monitor.getNetworkRequestHandler(
        { pageId: 'page-1', requestId: 'req-1', includeResponseBody: true },
        {} as never,
        tabId,
      );
      expect(refused.isError).toBe(true);

      await monitor.listNetworkRequestsHandler({ captureResponseBodies: true, urlPattern: '/v3/' }, {} as never, tabId);
      expect(listeners.size).toBe(1);
      removed(tabId);
      await vi.waitFor(() => expect(listeners.size).toBe(0));
      const after = await monitor.listNetworkRequestsHandler({ pageId: 'page-1' }, {} as never, tabId);
      expect(parseJson(after)).toEqual({ pageId: 'page-1', requestCount: 0, requests: [] });
    } finally {
      if (original) {
        (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = original;
      } else {
        delete (globalThis as Partial<typeof globalThis> & { chrome?: typeof globalThis.chrome }).chrome;
      }
    }
  });

  it('redacts sensitive headers and truncates oversized postData in extension network history', async () => {
    const original = globalThis.chrome;
    const hooks: Record<string, (details: Json) => void> = {};
    const hook = (name: string) => ({
      addListener: vi.fn((callback: (details: Json) => void) => {
        hooks[name] = callback;
      }),
    });
    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      webRequest: {
        onBeforeRequest: hook('before'),
        onSendHeaders: hook('headers'),
        onCompleted: hook('completed'),
        onErrorOccurred: hook('failed'),
      },
      tabs: {
        onRemoved: { addListener: vi.fn() },
      },
    } as unknown as typeof globalThis.chrome;

    try {
      vi.resetModules();
      const monitor = await import('../../src/extension/tools/handlers/state.js');
      const tabId = 778;
      const start = Date.parse('2026-10-31T00:00:00Z');
      const bigPayload = 'x'.repeat(40 * 1024);
      hooks.before?.({
        tabId,
        requestId: 'w-big',
        url: `${ORIGIN}/v3/upload`,
        method: 'POST',
        type: 'xmlhttprequest',
        requestBody: { formData: { data: [bigPayload] } },
        timeStamp: start,
      });
      hooks.headers?.({
        tabId,
        requestId: 'w-big',
        requestHeaders: [
          { name: 'Authorization', value: 'Bearer secret' },
          { name: 'Cookie', value: 'sid=secret' },
          { name: 'Accept', value: 'application/json' },
        ],
      });
      hooks.completed?.({
        tabId,
        requestId: 'w-big',
        statusCode: 200,
        statusLine: 'HTTP/1.1 200 OK',
        responseHeaders: [
          { name: 'Set-Cookie', value: 'sid=next; HttpOnly' },
          { name: 'Content-Type', value: 'application/json' },
        ],
        timeStamp: start + 10,
      });
      // Reusing the same Chrome requestId after completion must not overwrite the finished response.
      hooks.headers?.({
        tabId,
        requestId: 'w-big',
        requestHeaders: [{ name: 'Accept', value: 'text/plain' }],
      });

      const parseJson = (result: Result): Json => JSON.parse((result.content[0] as { text: string }).text) as Json;
      const read = parseJson(
        await monitor.getNetworkRequestHandler({ pageId: 'page-1', requestId: 'req-1' }, {} as never, tabId),
      );
      expect(read.headers).toEqual({
        Authorization: '[redacted]',
        Cookie: '[redacted]',
        Accept: 'application/json',
      });
      expect((read.response as Json).headers).toEqual({
        'Set-Cookie': '[redacted]',
        'Content-Type': 'application/json',
      });
      expect(typeof read.postData).toBe('string');
      expect((read.postData as string).length).toBeLessThanOrEqual(32 * 1024);
      expect((read.postData as string).endsWith('...[truncated]')).toBe(true);
    } finally {
      if (original) {
        (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = original;
      } else {
        delete (globalThis as Partial<typeof globalThis> & { chrome?: typeof globalThis.chrome }).chrome;
      }
    }
  });
});
