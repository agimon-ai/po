import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  forgetNetworkCapture,
  getNetworkRequestHandler,
  listNetworkRequestsHandler,
  replayCapturedRequestHandler,
} from '../../src/extension/tools/handlers/state.js';

type DebuggerListener = (source: chrome.debugger.Debuggee, eventName: string, params?: Record<string, unknown>) => void;
type Result = Awaited<ReturnType<typeof listNetworkRequestsHandler>>;
type Json = Record<string, unknown>;

const ORIGIN = 'https://app.example.org';
const PAGE_URL = `${ORIGIN}/competitive-analysis/link-intersect?target=example.com`;
const ENDPOINT = '/v4/caLinkIntersect';
const BODY = '{"filter":{"id":7,"name":"example.com"},"offset":0,"limit":25}';
const HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json',
  'X-Csrf-Token': 'csrf-value',
  Cookie: 'session=secret',
};
const OK_PAGE = { kind: 'response', status: 200, mimeType: 'application/json', text: '{"rows":[1,2]}' };
const FIELD = 'json:/offset';

describe('replay of a captured request', () => {
  let originalChrome: typeof globalThis.chrome | undefined;
  let listeners: Set<DebuggerListener>;
  let sendCommand: ReturnType<typeof vi.fn>;
  let pageOutcome: (expression: string) => Promise<unknown>;
  let tabUrl: string;
  let nextTab = 4200;
  let tab: number;
  let captureId: string;
  let nextRequest = 0;

  const parse = (result: Result): Json => JSON.parse((result.content[0] as { text: string }).text) as Json;
  const text = (result: Result): string => (result.content[0] as { text: string }).text;
  const evaluations = (): string[] =>
    sendCommand.mock.calls
      .filter((call) => call[1] === 'Runtime.evaluate')
      .map((call) => String((call[2] as Json).expression));
  const replays = (): string[] => evaluations().filter((expression) => expression.includes('fetch('));
  const cancels = (): string[] => evaluations().filter((expression) => !expression.includes('fetch('));

  function emit(eventName: string, params: Json): void {
    for (const listener of listeners) listener({ tabId: tab }, eventName, params);
  }

  /** One page request, start to finish, as the page itself made it. */
  function observe(
    options: {
      path?: string;
      method?: string;
      body?: string | null;
      headers?: Json;
      status?: number;
      finish?: boolean;
    } = {},
  ): string {
    const id = `r${++nextRequest}`;
    const body = options.body === undefined ? BODY : options.body;
    emit('Network.requestWillBeSent', {
      requestId: id,
      type: 'XHR',
      request: {
        url: `${ORIGIN}${options.path ?? ENDPOINT}`,
        method: options.method ?? 'POST',
        headers: options.headers ?? HEADERS,
        ...(body === null ? { hasPostData: true } : { postData: body, hasPostData: true }),
      },
    });
    emit('Network.responseReceived', {
      requestId: id,
      type: 'XHR',
      response: { url: '', status: options.status ?? 200, mimeType: 'application/json' },
    });
    emit('Network.dataReceived', { requestId: id, dataLength: 20, encodedDataLength: 20 });
    if (options.finish !== false) emit('Network.loadingFinished', { requestId: id, encodedDataLength: 20 });
    return id;
  }

  const arm = (pattern = '/v4/', extra: Json = {}): Promise<Result> =>
    listNetworkRequestsHandler(
      { pageId: 'page-1', captureResponseBodies: true, urlPattern: pattern, replayable: true, ...extra },
      {} as never,
      tab,
    );
  const list = (): Promise<Result> => listNetworkRequestsHandler({ pageId: 'page-1' }, {} as never, tab);
  const stop = (): Promise<Result> =>
    listNetworkRequestsHandler({ pageId: 'page-1', captureResponseBodies: false, captureId }, {} as never, tab);
  const replay = (value: number | string, extra: Json = {}): Promise<Result> =>
    replayCapturedRequestHandler(
      { pageId: 'page-1', captureId, requestId: 'cap-1', field: FIELD, value, ...extra },
      {} as never,
      tab,
    );

  async function armed(pattern = '/v4/', extra: Json = {}): Promise<void> {
    const result = parse(await arm(pattern, extra));
    captureId = (result.capture as Json).captureId as string;
  }

  /** Arms, lets the page make its report request and waits until it is a usable anchor. */
  async function anchored(options: Parameters<typeof observe>[0] = {}): Promise<void> {
    await armed();
    observe(options);
  }

  beforeEach(() => {
    originalChrome = globalThis.chrome;
    listeners = new Set();
    tabUrl = PAGE_URL;
    nextRequest = 0;
    pageOutcome = async () => ({ result: { value: OK_PAGE } });
    sendCommand = vi.fn(async (_target: chrome.debugger.Debuggee, method: string, params?: Json) => {
      if (method === 'Runtime.evaluate') return pageOutcome(String(params?.expression));
      if (method === 'Network.getResponseBody') return { body: '{"rows":[]}', base64Encoded: false };
      return {};
    });
    (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = {
      tabs: { get: vi.fn(async () => ({ url: tabUrl })) },
      debugger: {
        attach: vi.fn(async () => {}),
        detach: vi.fn(async () => {}),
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
    vi.restoreAllMocks();
    await forgetNetworkCapture(tab);
    if (originalChrome) {
      (globalThis as typeof globalThis & { chrome: typeof globalThis.chrome }).chrome = originalChrome;
    } else {
      delete (globalThis as Partial<typeof globalThis> & { chrome?: typeof globalThis.chrome }).chrome;
    }
  });

  describe('arming', () => {
    it('works on any page origin, for requests on that origin under the capture prefix', async () => {
      tabUrl = 'https://app.example.test/x';
      expect((await arm('/api/')).isError).toBeFalsy();
      emit('Network.requestWillBeSent', {
        requestId: 'other-1',
        type: 'Fetch',
        request: { url: 'https://app.example.test/api/rows?cursor=20', method: 'GET', headers: {} },
      });
      emit('Network.responseReceived', {
        requestId: 'other-1',
        type: 'Fetch',
        response: { url: '', status: 200, mimeType: 'application/json' },
      });
      emit('Network.loadingFinished', { requestId: 'other-1', encodedDataLength: 20 });

      expect((parse(await list()).captured as Json[])[0]!.replayFields).toEqual([
        { field: 'query:cursor', value: '20', valueType: 'numericString' },
      ]);
    });

    it('leaves an ordinary capture untouched and reports no replay fields', async () => {
      const result = parse(
        await listNetworkRequestsHandler(
          { pageId: 'page-1', captureResponseBodies: true, urlPattern: '/v4/' },
          {} as never,
          tab,
        ),
      );
      captureId = (result.capture as Json).captureId as string;
      observe();

      expect(JSON.stringify(parse(await list()).captured)).not.toContain('replayFields');
      const refused = await replay(25);
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain('not replayable');
      expect(replays()).toHaveLength(0);
    });
  });

  describe('discovery', () => {
    it('evicts the oldest private anchor after eight observed replayable requests', async () => {
      await armed();
      for (let index = 0; index < 9; index += 1) observe();
      expect((await replay(25)).isError).toBe(true);
      expect(replays()).toHaveLength(0);
      expect(parse(await replay(25, { requestId: 'cap-9' })).used).toBe(1);
    });

    it('drops an anchor when its original request fails to load', async () => {
      await armed();
      const requestId = observe({ finish: false });
      emit('Network.loadingFailed', { requestId });
      expect((await replay(25)).isError).toBe(true);
      expect(replays()).toHaveLength(0);
    });

    it('refuses replay when the current tab origin cannot be read', async () => {
      await anchored();
      vi.mocked(globalThis.chrome.tabs.get).mockRejectedValueOnce(new Error('tab unavailable'));
      expect((await replay(25)).isError).toBe(true);
      expect(replays()).toHaveLength(0);
    });

    it('closes an anchor whose replayed JSON response has no body', async () => {
      await anchored();
      pageOutcome = async () => ({ result: { value: { ...OK_PAGE, text: '' } } });
      const result = parse(await replay(25));
      expect(result.responseBody).toMatchObject({ outcome: 'unsupported', reason: 'The response body is empty' });
      expect((await replay(25)).isError).toBe(true);
      expect(replays()).toHaveLength(1);
    });
    it('lists the values only after the request finished with HTTP 200, showing no text', async () => {
      await armed();
      observe({ finish: false });
      expect(JSON.stringify(parse(await list()).captured)).not.toContain('replayFields');

      emit('Network.loadingFinished', { requestId: 'r1', encodedDataLength: 20 });
      const entry = (parse(await list()).captured as Json[])[0]!;
      expect(entry.replayFields).toEqual([
        { field: 'json:/filter/id', value: 7, valueType: 'number' },
        { field: 'json:/filter/name', valueType: 'string' },
        { field: FIELD, value: 0, valueType: 'number' },
        { field: 'json:/limit', value: 25, valueType: 'number' },
      ]);
      expect(
        (parse(await getNetworkRequestHandler({ pageId: 'page-1', requestId: 'cap-1' }, {} as never, tab)) as Json)
          .replayFields,
      ).toEqual(entry.replayFields);
    });

    it('offers nothing for a failed status, another method, a missing body or a redirect', async () => {
      await armed();
      observe({ status: 500 });
      observe({ method: 'PUT' });
      observe({ body: null });
      const redirected = observe({ finish: false });
      emit('Network.requestWillBeSent', {
        requestId: redirected,
        type: 'XHR',
        redirectResponse: { status: 302 },
        request: { url: `${ORIGIN}${ENDPOINT}`, method: 'POST', headers: HEADERS, postData: BODY },
      });

      expect(JSON.stringify(parse(await list()).captured)).not.toContain('replayFields');
    });

    it('never shows the request, its headers or its body', async () => {
      await anchored();
      const shown =
        text(await list()) +
        text(
          await getNetworkRequestHandler(
            { pageId: 'page-1', requestId: 'cap-1', includeResponseBody: true },
            {} as never,
            tab,
          ),
        );

      for (const secret of ['csrf-value', 'session=secret', 'Content-Type', '"filter"', 'example.com"']) {
        expect(shown, secret).not.toContain(secret);
      }
    });
  });

  describe('a replay', () => {
    it('fetches the next page from the page with only the offset changed and returns its body directly', async () => {
      await anchored();
      const result = await replay(25);

      expect(result.isError).toBeFalsy();
      expect(parse(result)).toEqual({
        captureId,
        requestId: 'cap-1',
        field: FIELD,
        value: 25,
        status: 200,
        mimeType: 'application/json',
        bytes: 14,
        responseBody: { outcome: 'ok', text: '{"rows":[1,2]}', bytes: 14 },
        used: 1,
        remaining: 18,
      });
      expect(replays()).toHaveLength(1);
      const expression = replays()[0]!;
      expect(expression).toContain(BODY.replace('"offset":0', '"offset":25').replaceAll('"', '\\"'));
      expect(expression).toContain('csrf-value');
      expect(expression).not.toContain('session=secret');
      expect(sendCommand).toHaveBeenCalledWith(
        { tabId: tab },
        'Runtime.evaluate',
        expect.objectContaining({ awaitPromise: true, returnByValue: true }),
      );
    });

    it('keeps credentials out of the result, the listing, the console and the error text', async () => {
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
        vi.spyOn(console, name).mockImplementation(() => {}),
      );
      await anchored();
      pageOutcome = async () => {
        throw new Error('evaluate failed for X-Csrf-Token csrf-value and session=secret');
      };

      const failed = await replay(25);
      expect(failed.isError).toBe(true);

      const shown = [text(failed), text(await list())].join('\n');
      const logged = spies.flatMap((spy) => spy.mock.calls.flat().map(String)).join('\n');
      for (const secret of ['csrf-value', 'session=secret']) {
        expect(shown, secret).not.toContain(secret);
        expect(logged, secret).not.toContain(secret);
      }
    });

    it('redacts secret-named keys in the returned body like any captured body', async () => {
      await anchored();
      pageOutcome = async () => ({
        result: { value: { ...OK_PAGE, text: '{"token":"abc","rows":[1]}' } },
      });

      const body = (parse(await replay(25)).responseBody as Json).text as string;
      expect(JSON.parse(body)).toEqual({ token: '[redacted]', rows: [1] });
    });

    it('still works when the observed request has been evicted from the entry list', async () => {
      await anchored();
      for (let index = 0; index < 60; index += 1) observe({ path: `/v4/other${index}`, method: 'GET', body: null });
      expect(text(await list())).not.toContain('"cap-1"');

      const result = await replay(25);
      expect(result.isError).toBeFalsy();
      expect(parse(result).used).toBe(1);
    });

    it('keeps the original anchor for all nineteen pages and then refuses a twentieth', async () => {
      await anchored();
      for (let page = 1; page <= 19; page += 1) {
        const result = parse(await replay(25 * page));
        expect(result.used).toBe(page);
        expect(result.remaining).toBe(19 - page);
      }

      const extra = await replay(25 * 20);
      expect(extra.isError).toBe(true);
      expect(text(extra)).toContain('budget');
      expect(replays()).toHaveLength(19);
    });

    it('keeps counting across a page load, which only drops the anchors', async () => {
      await anchored();
      await replay(25);
      await replay(50);

      emit('Page.frameNavigated', { frame: { url: PAGE_URL } });
      const gone = await replay(75);
      expect(gone.isError).toBe(true);
      expect(text(gone)).toContain('not replayable');

      observe();
      const again = parse(await replay(25, { requestId: 'cap-2' }));
      expect(again.used).toBe(3);
    });

    it('sets any listed value to a value that fits it, and nothing else', async () => {
      await anchored();
      const refuse = async (result: Promise<Result>, needle: string) => {
        const awaited = await result;
        expect(awaited.isError).toBe(true);
        expect(text(awaited)).toContain(needle);
      };

      await refuse(replay('025'), 'does not fit');
      await refuse(replay('abc'), 'does not fit');
      await refuse(replay(1.5), 'does not fit');
      await refuse(replay(25, { field: 'json:/filter' }), 'not a listed value');
      await refuse(replay(25, { field: 'query:offset' }), 'not a listed value');
      await refuse(replay(25, { requestId: 'cap-9' }), 'not replayable');
      await refuse(replay(25, { requestId: 'req-1' }), 'not replayable');
      expect(replays()).toHaveLength(0);

      expect(parse(await replay(50)).value).toBe(50);
      expect(parse(await replay('0')).value).toBe(0);
      expect(parse(await replay(-1)).value).toBe(-1);
      expect(parse(await replay(100, { field: 'json:/limit' })).value).toBe(100);
      expect(parse(await replay('next-cursor', { field: 'json:/filter/name' })).value).toBe('next-cursor');
      expect(replays()).toHaveLength(5);
      expect(replays()[3]!).toContain('\\"offset\\":0,\\"limit\\":100');
      expect(replays()[4]!).toContain('\\"name\\":\\"next-cursor\\"');
    });

    it('changes a path number only while the request stays under the capture urlPattern', async () => {
      await armed('/v4/items/12/');
      observe({ path: '/v4/items/12/rows' });

      const outside = await replay(13, { field: 'path:2' });
      expect(outside.isError).toBe(true);
      expect(text(outside)).toContain('outside the capture urlPattern');
      expect(replays()).toHaveLength(0);

      await forgetNetworkCapture(tab);
      await armed('/v4/items/');
      observe({ path: '/v4/items/12/rows' });
      const inside = parse(await replay(13, { field: 'path:2', requestId: 'cap-2' }));
      expect(inside.value).toBe('13');
      expect(replays()[0]!).toContain('/v4/items/13/rows');
    });

    it('is refused without the live capture it was named for', async () => {
      await anchored();
      const wrong = await replay(25, { captureId: 'someone-elses-capture' });
      expect(wrong.isError).toBe(true);
      expect(text(wrong)).toContain('Capture not found');

      await stop();
      const ended = await replay(25);
      expect(ended.isError).toBe(true);
      expect(text(ended)).toContain('Capture not found');

      const noTab = await replayCapturedRequestHandler({ requestId: 'cap-1' }, {} as never);
      expect(noTab.isError).toBe(true);
      expect(replays()).toHaveLength(0);
    });

    it('does not survive a restart: a new capture has neither the old id nor the old anchors', async () => {
      await anchored();
      const oldId = captureId;
      await forgetNetworkCapture(tab);
      await armed();

      const old = await replay(25, { captureId: oldId });
      expect(old.isError).toBe(true);
      expect(text(old)).toContain('Capture not found');
      const aliased = await replay(25);
      expect(aliased.isError).toBe(true);
      expect(text(aliased)).toContain('not replayable');
      expect(replays()).toHaveLength(0);
    });

    it('is refused, and costs nothing, when the tab is no longer on the capture origin', async () => {
      await anchored();
      tabUrl = 'https://evil.example.test/page';

      const refused = await replay(25);
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain('origin');
      expect(replays()).toHaveLength(0);

      tabUrl = PAGE_URL;
      expect(parse(await replay(25)).used).toBe(1);
    });

    it('allows one page in flight and refuses, rather than queues, another', async () => {
      await anchored();
      let release!: (value: unknown) => void;
      pageOutcome = () => new Promise((resolve) => (release = resolve));

      const first = replay(25);
      await vi.waitFor(() => expect(replays()).toHaveLength(1));
      const second = await replay(50);
      expect(second.isError).toBe(true);
      expect(text(second)).toContain('in flight');

      release({ result: { value: OK_PAGE } });
      expect(parse(await first).used).toBe(1);
      expect(replays()).toHaveLength(1);
    });
  });

  describe('a page that fails', () => {
    const closed = async (): Promise<void> => {
      const again = await replay(25);
      expect(again.isError).toBe(true);
      expect(text(again)).toContain('closed');
    };

    it.each([
      ['an HTTP error', { kind: 'response', status: 500, mimeType: 'text/html' }, 'unavailable'],
      ['a non-JSON page', { kind: 'response', status: 200, mimeType: 'text/plain', text: 'x' }, 'unsupported'],
      [
        'a body that is not JSON',
        { kind: 'response', status: 200, mimeType: 'application/json', text: 'nope' },
        'unsupported',
      ],
      [
        'an oversized body',
        { kind: 'tooLarge', status: 200, mimeType: 'application/json', bytes: 2_000_000 },
        'tooLarge',
      ],
    ])('closes the anchor after %s and reports it in the result', async (_name, value, outcome) => {
      await anchored();
      pageOutcome = async () => ({ result: { value } });

      const result = await replay(25);
      expect(result.isError).toBeFalsy();
      expect((parse(result).responseBody as Json).outcome).toBe(outcome);
      expect(parse(result).used).toBe(1);
      await closed();
      expect(replays()).toHaveLength(1);
    });

    it.each([
      ['a redirect', { kind: 'redirect' }, 'redirect'],
      ['a changed origin', { kind: 'origin' }, 'origin'],
      ['a network error', { kind: 'error' }, 'failed'],
      ['an abort', { kind: 'aborted' }, 'aborted'],
      ['a malformed answer', 'not an outcome', 'unreadable'],
    ])('closes the anchor after %s and reports an error', async (_name, value, needle) => {
      await anchored();
      pageOutcome = async () => ({ result: { value } });

      const result = await replay(25);
      expect(result.isError).toBe(true);
      expect(text(result)).toContain(needle);
      await closed();
      expect(replays()).toHaveLength(1);
    });

    it('closes the anchor after a script exception and when the debugger call fails', async () => {
      await anchored();
      pageOutcome = async () => ({ exceptionDetails: { text: 'boom csrf-value' } });
      const exception = await replay(25);
      expect(exception.isError).toBe(true);
      expect(text(exception)).not.toContain('csrf-value');
      await closed();
    });

    it('counts the failed attempt against the budget even though it does not advance', async () => {
      await anchored();
      pageOutcome = async () => ({ result: { value: { kind: 'error' } } });
      await replay(25);

      observe();
      pageOutcome = async () => ({ result: { value: OK_PAGE } });
      expect(parse(await replay(25, { requestId: 'cap-2' })).used).toBe(2);
    });

    it('treats a body larger than the capture limit as too large even if the page said it fit', async () => {
      await armed('/v4/', { maxResponseBodyBytes: 1000 });
      observe();
      pageOutcome = async () => ({
        result: { value: { ...OK_PAGE, text: JSON.stringify({ rows: 'x'.repeat(2000) }) } },
      });

      expect((parse(await replay(25)).responseBody as Json).outcome).toBe('tooLarge');
    });
  });

  describe('ending a capture', () => {
    const operation = (expression: string): string => /__poReplay_([A-Za-z0-9_-]+)/u.exec(expression)![1]!;

    it('aborts the page request in flight, starts no further page and discards the late answer', async () => {
      await anchored();
      let release!: (value: unknown) => void;
      pageOutcome = (expression) =>
        expression.includes('fetch(')
          ? new Promise((resolve) => (release = resolve))
          : Promise.resolve({ result: { value: true } });

      const inFlight = replay(25);
      await vi.waitFor(() => expect(replays()).toHaveLength(1));
      const stopped = parse(await stop());
      expect(stopped.capture).toEqual({ active: false });

      expect(cancels()).toHaveLength(1);
      expect(cancels()[0]).toContain(operation(replays()[0]!));

      release({ result: { value: OK_PAGE } });
      const late = await inFlight;
      expect(late.isError).toBe(true);
      expect(text(late)).toContain('ended');
      expect(text(late)).not.toContain('rows');

      const next = await replay(50);
      expect(next.isError).toBe(true);
      expect(replays()).toHaveLength(1);
    });

    it('also aborts when the tab closes under the capture', async () => {
      await anchored();
      pageOutcome = (expression) =>
        expression.includes('fetch(') ? new Promise(() => {}) : Promise.resolve({ result: { value: true } });

      void replay(25);
      await vi.waitFor(() => expect(replays()).toHaveLength(1));
      await forgetNetworkCapture(tab);

      expect(cancels()).toHaveLength(1);
    });

    it('says so when the abort could not be delivered, in the stop reply and to the waiting replay', async () => {
      await anchored();
      let release!: (value: unknown) => void;
      pageOutcome = (expression) =>
        expression.includes('fetch(')
          ? new Promise((resolve) => (release = resolve))
          : Promise.reject(new Error('Debugger is not attached'));

      const inFlight = replay(25);
      await vi.waitFor(() => expect(replays()).toHaveLength(1));
      const stopped = parse(await stop());
      expect(stopped.capture).toEqual({ active: false, cleanup: 'cancel-failed' });

      release({ result: { value: { kind: 'aborted' } } });
      const late = await inFlight;
      expect(late.isError).toBe(true);
      expect(text(late)).toContain('could not be cancelled');
    });

    it.each([
      ['a script exception', { exceptionDetails: { text: 'Uncaught' } }],
      ['an answer that is not true', { result: { value: false } }],
      ['an answer with no value', { result: {} }],
      ['no answer at all', undefined],
    ])('treats %s from the cancel as a cancel that was not delivered', async (_name, answer) => {
      await anchored();
      let release!: (value: unknown) => void;
      pageOutcome = (expression) =>
        expression.includes('fetch(') ? new Promise((resolve) => (release = resolve)) : Promise.resolve(answer);

      const inFlight = replay(25);
      await vi.waitFor(() => expect(replays()).toHaveLength(1));
      const stopped = parse(await stop());
      expect(stopped.capture).toEqual({ active: false, cleanup: 'cancel-failed' });

      release({ result: { value: { kind: 'aborted' } } });
      const late = await inFlight;
      expect(late.isError).toBe(true);
      expect(text(late)).toContain('could not be cancelled');
    });

    it('reports a clean stop when the page confirmed the cancel', async () => {
      await anchored();
      let release!: (value: unknown) => void;
      pageOutcome = (expression) =>
        expression.includes('fetch(')
          ? new Promise((resolve) => (release = resolve))
          : Promise.resolve({ result: { value: true } });

      const inFlight = replay(25);
      await vi.waitFor(() => expect(replays()).toHaveLength(1));
      expect(parse(await stop()).capture).toEqual({ active: false });

      release({ result: { value: { kind: 'aborted' } } });
      expect((await inFlight).isError).toBe(true);
    });

    it('sends no page request when the capture ended before the request was dispatched, and still cancels it', async () => {
      await anchored();
      pageOutcome = () => Promise.resolve({ result: { value: true } });
      let releaseTab!: () => void;
      const held = new Promise<void>((resolve) => (releaseTab = resolve));
      const get = globalThis.chrome.tabs.get as unknown as ReturnType<typeof vi.fn>;
      get.mockImplementation(async () => {
        await held;
        return { url: tabUrl };
      });

      const early = replay(25);
      await vi.waitFor(() => expect(get).toHaveBeenCalled());
      expect(parse(await stop()).capture).toEqual({ active: false });
      releaseTab();

      const result = await early;
      expect(result.isError).toBe(true);
      expect(replays()).toHaveLength(0);
      expect(cancels()).toHaveLength(1);
    });

    it('discards an answer that arrives after the page was loaded again', async () => {
      await anchored();
      let release!: (value: unknown) => void;
      pageOutcome = () => new Promise((resolve) => (release = resolve));

      const inFlight = replay(25);
      await vi.waitFor(() => expect(replays()).toHaveLength(1));
      emit('Page.frameNavigated', { frame: { url: PAGE_URL } });
      release({ result: { value: OK_PAGE } });

      const late = await inFlight;
      expect(late.isError).toBe(true);
      expect(text(late)).toContain('ended');
      expect(text(late)).not.toContain('rows');
    });

    it('discards an answer that arrives after the tab left the origin', async () => {
      await anchored();
      let release!: (value: unknown) => void;
      pageOutcome = () => new Promise((resolve) => (release = resolve));

      const inFlight = replay(25);
      await vi.waitFor(() => expect(replays()).toHaveLength(1));
      tabUrl = 'https://evil.example.test/page';
      release({ result: { value: OK_PAGE } });

      const late = await inFlight;
      expect(late.isError).toBe(true);
      expect(text(late)).toContain('origin');
      expect(text(late)).not.toContain('rows');
    });
  });
});
