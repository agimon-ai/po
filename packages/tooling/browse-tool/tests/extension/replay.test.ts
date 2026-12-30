import vm from 'node:vm';

import { describe, expect, it, vi } from 'vitest';

import {
  buildTemplate,
  cancelExpression,
  patchTemplate,
  readPageOutcome,
  replayableRequest,
  replayExpression,
  replayFields,
  type ReplayTemplate,
} from '../../src/extension/tools/handlers/replay.js';

const ORIGIN = 'https://app.example.com';
const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Csrf-Token': 'csrf-value' };
const BODY = '{"filter":{"id":7,"name":"example.com"},"offset":0,"limit":25}';
/** The shape of the content gap request the analytics page POSTs to /v4/caGetKeywords, with stand-in values. */
const CONTENT_GAP =
  '{"args":{"country":"us","date":"2026-10-30","target":{"mode":"subdomains","protocol":"both","url":"example.com/"}},' +
  '"competitors":[{"mode":"subdomains","protocol":"both","url":"competitor.example/"}],' +
  '"params":{"filter":["And",[["Gt","volume",0]]],"offset":0,"order_by":[["volume","Desc"]],"shape":[98],"size":50},' +
  '"queryParams":{"filter_range_from":1,"filter_range_to":10}}';
/** The shape of the JSON the link intersect page GETs as /v4/caLinkIntersect?input=..., spaces included. */
const LINK_INTERSECT =
  '{"backlinks_params":{"offset":0,"order_by":[["domain_rating","Desc"]],"shape":[53],"size":100},' +
  '"competitors":[{"mode":"subdomains","protocol":"both","url":"competitor.example/"}],"mode":"refdomains",' +
  '"params":{"filter":["Not linking","all"],"offset":0,"order_by":[["intersect","Desc"]],"shape":[11],"size":25},' +
  '"target":{"mode":"subdomains","protocol":"both","url":"example.com/"}}';
const LINK_INTERSECT_URL = `${ORIGIN}/v4/caLinkIntersect?input=${encodeURIComponent(LINK_INTERSECT)}`;

function postTemplate(overrides: Partial<Parameters<typeof buildTemplate>[0]> = {}): ReplayTemplate {
  const template = buildTemplate({
    method: 'POST',
    url: `${ORIGIN}/v4/caLinkIntersect`,
    headers: JSON_HEADERS,
    postData: BODY,
    hasPostData: true,
    origin: ORIGIN,
    ...overrides,
  });
  if (!template) throw new Error('expected a template');
  return template;
}

function getTemplate(url: string): ReplayTemplate {
  const template = buildTemplate({ method: 'GET', url, headers: { 'X-Client-Version': '1' }, origin: ORIGIN });
  if (!template) throw new Error('expected a template');
  return template;
}

describe('replay policy', () => {
  it('allows GET and POST on any path of the capture origin, and nothing else', () => {
    expect(replayableRequest('POST', `${ORIGIN}/v4/caLinkIntersect?x=1`, ORIGIN)?.pathname).toBe('/v4/caLinkIntersect');
    expect(replayableRequest('GET', `${ORIGIN}/v4/anything/else`, ORIGIN)?.pathname).toBe('/v4/anything/else');

    for (const [method, url] of [
      ['PUT', `${ORIGIN}/v4/caLinkIntersect`],
      ['DELETE', `${ORIGIN}/v4/caLinkIntersect`],
      ['post', `${ORIGIN}/v4/caLinkIntersect`],
      ['POST', `http://app.example.com/v4/caLinkIntersect`],
      ['POST', `https://evil.example.test/v4/caLinkIntersect`],
      ['POST', `https://app.example.com.evil.test/v4/caLinkIntersect`],
      ['POST', `https://user:pw@app.example.com/v4/caLinkIntersect`],
      ['POST', 'not a url'],
    ] as const) {
      expect(replayableRequest(method, url, ORIGIN), `${method} ${url}`).toBeUndefined();
    }
    expect(replayableRequest(undefined, `${ORIGIN}/v4/caLinkIntersect`, ORIGIN)).toBeUndefined();
    expect(replayableRequest('POST', undefined, ORIGIN)).toBeUndefined();
  });
});

describe('replay template', () => {
  it('keeps the page-set headers, drops browser-managed ones and cookies, and drops the URL fragment', () => {
    const template = postTemplate({
      url: `${ORIGIN}/v4/caLinkIntersect?x=1#frag`,
      headers: {
        ...JSON_HEADERS,
        Cookie: 'session=secret',
        Referer: 'https://app.example.com/x',
        Origin: ORIGIN,
        'User-Agent': 'Mozilla',
        'Sec-Ch-Ua': 'x',
        'Sec-Fetch-Mode': 'cors',
        Host: 'app.example.com',
        'Content-Length': '10',
        'Accept-Encoding': 'gzip',
        Connection: 'keep-alive',
        'Proxy-Authorization': 'x',
        ':authority': 'app.example.com',
      },
    });

    expect(template.url).toBe(`${ORIGIN}/v4/caLinkIntersect?x=1`);
    expect(
      Object.fromEntries(Object.entries(template.headers).map(([key, value]) => [key.toLowerCase(), value])),
    ).toEqual({
      'content-type': 'application/json',
      accept: 'application/json',
      'x-csrf-token': 'csrf-value',
    });
  });

  it('holds the long link intersect GET, and refuses a template it cannot hold safely', () => {
    const base = {
      method: 'POST',
      url: `${ORIGIN}/v4/caLinkIntersect`,
      headers: JSON_HEADERS,
      postData: BODY,
      origin: ORIGIN,
    };

    expect(getTemplate(`${LINK_INTERSECT_URL}&pad=${'a'.repeat(14_000)}`).url.length).toBeGreaterThan(14_000);
    expect(buildTemplate({ ...base, method: 'PUT' })).toBeUndefined();
    expect(buildTemplate({ ...base, origin: 'https://other.example.test' })).toBeUndefined();
    expect(buildTemplate({ ...base, postData: undefined, hasPostData: true })).toBeUndefined();
    expect(buildTemplate({ ...base, method: 'GET' })).toBeUndefined();
    expect(buildTemplate({ ...base, headers: { 'X-Bad': 'a\r\nCookie: b' } })).toBeUndefined();
    expect(buildTemplate({ ...base, headers: { 'bad name': 'a' } })).toBeUndefined();
    expect(buildTemplate({ ...base, headers: 'nope' })).toBeUndefined();
    expect(buildTemplate({ ...base, headers: { 'X-Big': 'a'.repeat(9 * 1024) } })).toBeUndefined();
    expect(buildTemplate({ ...base, postData: `{"offset":0,"pad":"${'a'.repeat(65 * 1024)}"}` })).toBeUndefined();
    expect(buildTemplate({ ...base, url: `${ORIGIN}/v4/x?${'a=b&'.repeat(8300)}` })).toBeUndefined();
  });
});

describe('replayFields', () => {
  const numbers = (fields: ReturnType<typeof replayFields>) => fields.filter((item) => item.valueType !== 'string');

  it('lists every number of the content gap body, arrays included, and only the names of its text', () => {
    const fields = replayFields(
      postTemplate({
        url: `${ORIGIN}/v4/caGetKeywords`,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        postData: CONTENT_GAP,
      }),
    );

    expect(numbers(fields)).toEqual([
      { field: 'json:/params/filter/1/0/2', value: 0, valueType: 'number' },
      { field: 'json:/params/offset', value: 0, valueType: 'number' },
      { field: 'json:/params/shape/0', value: 98, valueType: 'number' },
      { field: 'json:/params/size', value: 50, valueType: 'number' },
      { field: 'json:/queryParams/filter_range_from', value: 1, valueType: 'number' },
      { field: 'json:/queryParams/filter_range_to', value: 10, valueType: 'number' },
    ]);
    expect(fields).toContainEqual({ field: 'json:/args/country', valueType: 'string' });
    expect(fields).toContainEqual({ field: 'json:/competitors/0/url', valueType: 'string' });
    expect(fields.filter((item) => item.valueType === 'string').every((item) => !('value' in item))).toBe(true);
    expect(JSON.stringify(fields)).not.toMatch(/example\.com|competitor.example|"us"|volume|subdomains|Desc|2026/u);
  });

  it('lists the values of the JSON the link intersect GET carries in its input parameter', () => {
    const fields = replayFields(getTemplate(LINK_INTERSECT_URL));

    expect(fields[0]).toEqual({ field: 'query:input', valueType: 'string' });
    expect(numbers(fields)).toEqual([
      { field: 'query:input|json:/backlinks_params/offset', value: 0, valueType: 'number' },
      { field: 'query:input|json:/backlinks_params/shape/0', value: 53, valueType: 'number' },
      { field: 'query:input|json:/backlinks_params/size', value: 100, valueType: 'number' },
      { field: 'query:input|json:/params/offset', value: 0, valueType: 'number' },
      { field: 'query:input|json:/params/shape/0', value: 11, valueType: 'number' },
      { field: 'query:input|json:/params/size', value: 25, valueType: 'number' },
    ]);
    expect(JSON.stringify(fields)).not.toMatch(/example\.com|competitor.example|refdomains|linking/u);
  });

  it('lists query, form, JSON and path values whatever they are called', () => {
    expect(replayFields(getTemplate(`${ORIGIN}/api/items/12/page/3?cursor=40&q=a%20b&rows=20`))).toEqual([
      { field: 'path:2', value: '12', valueType: 'numericString' },
      { field: 'path:4', value: '3', valueType: 'numericString' },
      { field: 'query:cursor', value: '40', valueType: 'numericString' },
      { field: 'query:q', valueType: 'string' },
      { field: 'query:rows', value: '20', valueType: 'numericString' },
    ]);
    expect(
      replayFields(postTemplate({ postData: '{"skip":"100","take":-7,"name":"x","f":1.5,"b":true,"n":null}' })),
    ).toEqual([
      { field: 'json:/skip', value: '100', valueType: 'numericString' },
      { field: 'json:/take', value: -7, valueType: 'number' },
      { field: 'json:/name', valueType: 'string' },
    ]);
    expect(replayFields(postTemplate({ postData: '[{"offset":0}]' }))).toEqual([
      { field: 'json:/0/offset', value: 0, valueType: 'number' },
    ]);
    const form = postTemplate({
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      postData: 'start=0&q=a+b&count=25',
    });
    expect(replayFields(form)).toEqual([
      { field: 'form:start', value: '0', valueType: 'numericString' },
      { field: 'form:q', valueType: 'string' },
      { field: 'form:count', value: '25', valueType: 'numericString' },
    ]);
  });

  it('reads any JSON formatting and any URL encoding', () => {
    expect(numbers(replayFields(postTemplate({ postData: '{ "offset" : 0,\n  "limit": 25 }' })))).toEqual([
      { field: 'json:/offset', value: 0, valueType: 'number' },
      { field: 'json:/limit', value: 25, valueType: 'number' },
    ]);
    const plus = encodeURIComponent('{"a b": 0, "c": [1, -2]}').replaceAll('%20', '+');
    expect(numbers(replayFields(getTemplate(`${ORIGIN}/api?input=${plus}`)))).toEqual([
      { field: 'query:input|json:/a b', value: 0, valueType: 'number' },
      { field: 'query:input|json:/c/0', value: 1, valueType: 'number' },
      { field: 'query:input|json:/c/1', value: -2, valueType: 'number' },
    ]);
    expect(numbers(replayFields(getTemplate(`${ORIGIN}/api?offset=%30`)))).toEqual([
      { field: 'query:offset', value: '0', valueType: 'numericString' },
    ]);
  });

  it('leaves out what a server could read another way', () => {
    expect(replayFields(postTemplate({ postData: '{"a":1,"a":2,"b":{"c":1},"b":{"d":2},"e":3}' }))).toEqual([
      { field: 'json:/e', value: 3, valueType: 'number' },
    ]);
    expect(replayFields(getTemplate(`${ORIGIN}/api?offset=0&offset=25&x=%ZZ&a|b=1&n=2`))).toEqual([
      { field: 'query:n', value: '2', valueType: 'numericString' },
    ]);
    expect(replayFields(postTemplate({ postData: 'offset=0', headers: { 'Content-Type': 'text/plain' } }))).toEqual([]);
  });

  it('stops at 256 fields and at depth eight', () => {
    const many = Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`n${index}`, index]));
    expect(replayFields(postTemplate({ postData: JSON.stringify(many) }))).toHaveLength(256);
    const deep = { a: { b: { c: { d: { e: { f: { g: { h: { i: { offset: 0 } } } } } } } } } };
    expect(replayFields(postTemplate({ postData: JSON.stringify(deep) }))).toEqual([]);
  });
});

describe('patchTemplate', () => {
  it('changes exactly the named body number and keeps every other byte', () => {
    const contentGap = postTemplate({ url: `${ORIGIN}/v4/caGetKeywords`, postData: CONTENT_GAP });

    expect(patchTemplate(contentGap, 'json:/params/offset', 50)).toEqual({
      url: `${ORIGIN}/v4/caGetKeywords`,
      postData: CONTENT_GAP.replace('"offset":0', '"offset":50'),
      value: 50,
    });
  });

  it('changes one number of the JSON in the link intersect input and leaves its encoding alone', () => {
    const patched = patchTemplate(getTemplate(LINK_INTERSECT_URL), 'query:input|json:/params/offset', '25');
    const expected = LINK_INTERSECT.replace(
      '"filter":["Not linking","all"],"offset":0',
      '"filter":["Not linking","all"],"offset":25',
    );

    expect(patched).toEqual({ url: `${ORIGIN}/v4/caLinkIntersect?input=${encodeURIComponent(expected)}`, value: 25 });
    const plus = (text: string) => encodeURIComponent(text).replaceAll('%20', '+');
    expect(
      patchTemplate(getTemplate(`${ORIGIN}/api?input=${plus('{"a b": [0, 1]}')}`), 'query:input|json:/a b/1', 9),
    ).toEqual({ url: `${ORIGIN}/api?input=${plus('{"a b": [0, 9]}')}`, value: 9 });
  });

  it('keeps any JSON formatting, and sets array members and negative numbers', () => {
    const pretty = postTemplate({ postData: '{ "offset" : 0,\n  "pages": [ {"at": 1}, {"at": -1} ] }' });
    expect(patchTemplate(pretty, 'json:/offset', 50)?.postData).toBe(
      '{ "offset" : 50,\n  "pages": [ {"at": 1}, {"at": -1} ] }',
    );
    expect(patchTemplate(pretty, 'json:/pages/1/at', -5)).toEqual({
      url: `${ORIGIN}/v4/caLinkIntersect`,
      postData: '{ "offset" : 0,\n  "pages": [ {"at": 1}, {"at": -5} ] }',
      value: -5,
    });
  });

  it('writes text such as a cursor into a text field, escaped for where it stands', () => {
    expect(patchTemplate(postTemplate({ postData: '{"cursor":"abc","q":"x"}' }), 'json:/cursor', 'de"f')).toEqual({
      url: `${ORIGIN}/v4/caLinkIntersect`,
      postData: '{"cursor":"de\\"f","q":"x"}',
      value: 'de"f',
    });
    expect(patchTemplate(getTemplate(`${ORIGIN}/api?after=abc&n=1`), 'query:after', "x y'z")).toEqual({
      url: `${ORIGIN}/api?after=x%20y%27z&n=1`,
      value: "x y'z",
    });
    const input = encodeURIComponent('{"cursor":"a","n":1}');
    expect(patchTemplate(getTemplate(`${ORIGIN}/api?input=${input}`), 'query:input|json:/cursor', 'b c')).toEqual({
      url: `${ORIGIN}/api?input=${encodeURIComponent('{"cursor":"b c","n":1}')}`,
      value: 'b c',
    });
  });

  it('keeps the type a field has and every other query, form or path byte', () => {
    const get = getTemplate(`${ORIGIN}/api/items/12/rows?cursor=40&q=a%20b+c&rows=20`);
    expect(patchTemplate(get, 'query:cursor', 60)).toEqual({
      url: `${ORIGIN}/api/items/12/rows?cursor=60&q=a%20b+c&rows=20`,
      value: '60',
    });
    expect(patchTemplate(get, 'path:2', 13)).toEqual({
      url: `${ORIGIN}/api/items/13/rows?cursor=40&q=a%20b+c&rows=20`,
      value: '13',
    });
    expect(patchTemplate(postTemplate({ postData: '{"skip":"100"}' }), 'json:/skip', 150)).toEqual({
      url: `${ORIGIN}/v4/caLinkIntersect`,
      postData: '{"skip":"150"}',
      value: '150',
    });
    const form = postTemplate({
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
      postData: 'start=0&q=a+b&count=25',
    });
    expect(patchTemplate(form, 'form:start', 25)).toEqual({
      url: `${ORIGIN}/v4/caLinkIntersect`,
      postData: 'start=25&q=a+b&count=25',
      value: '25',
    });
  });

  it('refuses anything but one existing value set to a value that fits it', () => {
    const template = postTemplate();

    for (const [field, value] of [
      ['json:/filter', 1],
      ['json:/offset/x', 1],
      ['json:/missing', 1],
      ['json:/constructor', 1],
      ['json:', 1],
      ['query:offset', 25],
      ['form:offset', 25],
      ['path:0', 25],
      ['query:input|json:/offset', 25],
      ['json:/offset', '025'],
      ['json:/offset', 'abc'],
      ['json:/offset', 1.5],
      ['json:/offset', Number.MAX_SAFE_INTEGER + 1],
      ['json:/offset', Number.NaN],
      ['json:/offset', null],
      ['json:/filter/name', 'x'.repeat(2049)],
      ['', 1],
      ['url', 1],
    ] as const) {
      expect(patchTemplate(template, field, value), `${field} ${String(value)}`).toBeUndefined();
    }
    const get = getTemplate(`${ORIGIN}/api/items/12?offset=0&offset=1&q=x`);
    expect(patchTemplate(get, 'query:offset', 2)).toBeUndefined();
    expect(patchTemplate(get, 'query:q', '\ud800')).toBeUndefined();
    expect(patchTemplate(get, 'path:1', 2)).toBeUndefined();
    expect(patchTemplate(get, 'path:2', 'abc')).toBeUndefined();
    expect(patchTemplate(get, 'path:9', 2)).toBeUndefined();
    expect(patchTemplate(postTemplate({ postData: '{"a":1,"a":2}' }), 'json:/a', 3)).toBeUndefined();
  });
});

interface FakeResponse {
  type?: string;
  redirected?: boolean;
  url?: string;
  status?: number;
  mime?: string;
  chunks?: Uint8Array[];
}

/** Runs a page-world expression in an isolated context whose only globals are the stubs it is given. */
function runInPage(
  expression: string,
  page: {
    origin?: string;
    fetch: (url: string, init: Record<string, unknown>) => unknown;
    /** Runs in the page before the expression is evaluated, as a cancel that arrives first would. */
    before?: (context: vm.Context) => void;
  },
) {
  const sandbox: Record<string, unknown> = {
    location: { origin: page.origin ?? ORIGIN },
    fetch: page.fetch,
    AbortController,
    TextDecoder,
    setTimeout,
    clearTimeout,
  };
  const context = vm.createContext(sandbox);
  page.before?.(context);
  return { context, result: vm.runInContext(expression, context) as Promise<unknown> };
}

function fakeResponse(spec: FakeResponse, plannedUrl: string, aborted: () => void) {
  const chunks = spec.chunks ?? [new TextEncoder().encode('{"rows":[]}')];
  let index = 0;
  return {
    type: spec.type ?? 'basic',
    redirected: spec.redirected ?? false,
    url: spec.url ?? plannedUrl,
    status: spec.status ?? 200,
    headers: {
      get: (name: string) => (name.toLowerCase() === 'content-type' ? (spec.mime ?? 'application/json') : null),
    },
    body: {
      getReader: () => ({
        read: async () =>
          index < chunks.length ? { done: false, value: chunks[index++] } : { done: true, value: undefined },
        cancel: async () => aborted(),
      }),
      cancel: async () => aborted(),
    },
  };
}

describe('replayExpression (page world)', () => {
  const url = `${ORIGIN}/v4/caLinkIntersect`;
  const plan = {
    method: 'POST' as const,
    url,
    headers: { 'Content-Type': 'application/json', 'X-Csrf-Token': 'csrf-value' },
    postData: '{"offset":25,"limit":25}',
  };
  const options = { origin: ORIGIN, maxBytes: 1024, timeoutMs: 1000, operation: 'op-1234' };

  it('sends the planned request from the page with the page credentials and no redirect following', async () => {
    const seen: { url: string; init: Record<string, unknown> }[] = [];
    const { result } = runInPage(replayExpression(plan, options), {
      fetch: (target, init) => {
        seen.push({ url: target, init });
        return Promise.resolve(fakeResponse({}, url, () => {}));
      },
    });

    expect(await result).toEqual({ kind: 'response', status: 200, mimeType: 'application/json', text: '{"rows":[]}' });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(url);
    expect(seen[0]!.init).toMatchObject({
      method: 'POST',
      headers: plan.headers,
      body: plan.postData,
      credentials: 'same-origin',
      redirect: 'manual',
      cache: 'no-store',
    });
    expect(seen[0]!.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('sends a GET without a body', async () => {
    const seen: Record<string, unknown>[] = [];
    const { result } = runInPage(replayExpression({ method: 'GET', url, headers: {} }, options), {
      fetch: (_target, init) => {
        seen.push(init);
        return Promise.resolve(fakeResponse({}, url, () => {}));
      },
    });

    await result;
    expect('body' in seen[0]!).toBe(false);
  });

  it('does not send anything when the page is no longer on the planned origin', async () => {
    let calls = 0;
    const { result } = runInPage(replayExpression(plan, options), {
      origin: 'https://evil.example.test',
      fetch: () => {
        calls += 1;
        return Promise.resolve(fakeResponse({}, url, () => {}));
      },
    });

    expect(await result).toEqual({ kind: 'origin' });
    expect(calls).toBe(0);
  });

  it('reports a redirect, an opaque redirect or a different final URL without reading the body', async () => {
    for (const spec of [
      { type: 'opaqueredirect', status: 0 },
      { redirected: true },
      { url: `${ORIGIN}/v4/elsewhere` },
    ]) {
      const { result } = runInPage(replayExpression(plan, options), {
        fetch: () => Promise.resolve(fakeResponse(spec, url, () => {})),
      });
      expect(await result).toEqual({ kind: 'redirect' });
    }
  });

  it('reports the status of a non-200 answer without reading its body', async () => {
    let cancelled = 0;
    const { result } = runInPage(replayExpression(plan, options), {
      fetch: () => Promise.resolve(fakeResponse({ status: 403, mime: 'text/html' }, url, () => (cancelled += 1))),
    });

    expect(await result).toEqual({ kind: 'response', status: 403, mimeType: 'text/html' });
    expect(cancelled).toBeGreaterThan(0);
  });

  it('stops reading past the size limit and reports how much it saw', async () => {
    const chunk = new Uint8Array(600);
    chunk.fill(97);
    let cancelled = 0;
    const { result } = runInPage(replayExpression(plan, options), {
      fetch: () => Promise.resolve(fakeResponse({ chunks: [chunk, chunk, chunk] }, url, () => (cancelled += 1))),
    });

    expect(await result).toEqual({ kind: 'tooLarge', status: 200, mimeType: 'application/json', bytes: 1200 });
    expect(cancelled).toBeGreaterThan(0);
  });

  it('never returns an error message, which could repeat a header value', async () => {
    const { result } = runInPage(replayExpression(plan, options), {
      fetch: () => Promise.reject(new Error('failed with X-Csrf-Token csrf-value')),
    });

    const outcome = await result;
    expect(outcome).toEqual({ kind: 'error' });
    expect(JSON.stringify(outcome)).not.toContain('csrf-value');
  });

  it('aborts on its own deadline', async () => {
    const { result } = runInPage(replayExpression(plan, { ...options, timeoutMs: 5 }), {
      fetch: (_target, init) =>
        new Promise((_resolve, reject) => {
          (init.signal as AbortSignal).addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });

    expect(await result).toEqual({ kind: 'aborted' });
  });

  it('can be cancelled from outside through its private per-operation handle, which is gone afterwards', async () => {
    const { context, result } = runInPage(replayExpression(plan, options), {
      fetch: (_target, init) =>
        new Promise((_resolve, reject) => {
          (init.signal as AbortSignal).addEventListener('abort', () => reject(new Error('aborted')));
        }),
    });
    const names = (): string[] => Object.getOwnPropertyNames(context).filter((name) => name.includes('op-1234'));

    expect(names()).toHaveLength(1);
    expect(vm.runInContext(cancelExpression('op-1234'), context)).toBe(true);
    expect(await result).toEqual({ kind: 'aborted' });
    expect(names()).toHaveLength(0);
  });

  it('never starts a request when its cancel reached the page first, and leaves no handle behind', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const { context, result } = runInPage(replayExpression(plan, options), {
        before: (page) => expect(vm.runInContext(cancelExpression('op-1234'), page)).toBe(true),
        fetch: () => {
          calls += 1;
          return Promise.resolve(fakeResponse({}, url, () => {}));
        },
      });

      expect(await result).toEqual({ kind: 'aborted' });
      expect(calls).toBe(0);
      expect(Object.getOwnPropertyNames(context).filter((name) => name.includes('op-1234'))).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels only the operation it names, and a cancel nobody claims expires by itself', async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const { context, result } = runInPage(replayExpression(plan, options), {
        before: (page) => {
          expect(vm.runInContext(cancelExpression('op-other'), page)).toBe(true);
          expect(Object.getOwnPropertyNames(page).filter((name) => name.includes('op-other'))).toHaveLength(1);
        },
        fetch: () => {
          calls += 1;
          return Promise.resolve(fakeResponse({}, url, () => {}));
        },
      });

      expect(await result).toMatchObject({ kind: 'response', status: 200 });
      expect(calls).toBe(1);
      const other = (): string[] => Object.getOwnPropertyNames(context).filter((name) => name.includes('op-other'));
      expect(other()).toHaveLength(1);
      vi.advanceTimersByTime(60_000);
      expect(other()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses an operation name that could break out of the expression', () => {
    expect(() => replayExpression(plan, { ...options, operation: "x'];alert(1);//" })).toThrow();
    expect(() => replayExpression(plan, { ...options, operation: '' })).toThrow();
    expect(() => cancelExpression("x'];alert(1);//")).toThrow();
  });
});

describe('readPageOutcome', () => {
  it('accepts only the outcomes the expression can produce and drops other fields', () => {
    expect(
      readPageOutcome({ kind: 'response', status: 200, mimeType: 'application/json', text: '{}', extra: 1 }),
    ).toEqual({
      kind: 'response',
      status: 200,
      mimeType: 'application/json',
      text: '{}',
    });
    expect(readPageOutcome({ kind: 'tooLarge', status: 200, bytes: 9 })).toEqual({
      kind: 'tooLarge',
      status: 200,
      bytes: 9,
    });
    for (const kind of ['origin', 'redirect', 'aborted', 'error']) {
      expect(readPageOutcome({ kind })).toEqual({ kind });
    }
  });

  it('rejects anything else', () => {
    for (const value of [
      undefined,
      null,
      'x',
      4,
      [],
      {},
      { kind: 'other' },
      { kind: 'response' },
      { kind: 'response', status: '200' },
    ]) {
      expect(readPageOutcome(value), JSON.stringify(value)).toBeUndefined();
    }
  });
});
