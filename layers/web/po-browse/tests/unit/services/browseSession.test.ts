import type { PoCodemodeNamespace, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { describe, expect, it, vi } from 'vitest';

import { createBrowseBinder, createBrowseSession } from '../../../src/services/browseSession';

const DOWNLOAD = {
  path: '/artifacts/s1/downloads/7d1/content-gap.csv',
  filename: 'content-gap.csv',
  bytes: 120,
  sha256: 'a'.repeat(64),
  sourceUrl: 'https://app.ahrefs.com/competitive-analysis/content-gap?target=agiflow.io',
};

const REPLAY = {
  captureId: 'capture-12345678',
  requestId: 'cap-1',
  field: 'json:/offset',
  value: 25,
  status: 200,
  mimeType: 'application/json',
  bytes: 14,
  responseBody: { outcome: 'ok', text: '{"rows":[1,2]}', bytes: 14 },
  used: 1,
  remaining: 18,
};

function members() {
  return {
    launch: vi.fn(async (_options: unknown) =>
      JSON.stringify({
        browserId: 'browser-seo',
        pageId: 'page-1',
        mode: 'extension',
        url: 'https://app.ahrefs.com/user/login',
        pid: 4242,
      }),
    ),
    navigate: vi.fn(async (_options: unknown) => 'Navigated'),
    snapshot: vi.fn(async (_options: unknown) => 'URL: https://app.ahrefs.com\n- button "Export" [uid=e290]'),
    screenshot: vi.fn(async (_options: unknown) => ({
      text: 'Screenshot saved to: /artifacts/s1/screenshots/page.jpeg',
      images: [{ data: 'aGk=', mimeType: 'image/jpeg' }],
    })),
    click: vi.fn(async (_options: unknown) => 'Clicked element successfully'),
    fill: vi.fn(async (_options: unknown) => 'Filled'),
    pressKey: vi.fn(async (_options: unknown) => 'Pressed'),
    waitFor: vi.fn(async (_options: unknown) => 'Waited'),
    download: vi.fn(async (_options: unknown) => JSON.stringify({ ...DOWNLOAD, downloadUrl: 'https://x?sig=secret' })),
    listNetworkRequests: vi.fn(async (_options: unknown) =>
      JSON.stringify({ pageId: 'page-1', requestCount: 0, requests: [] }),
    ),
    getNetworkRequest: vi.fn(async (_options: unknown) => JSON.stringify({ id: 'cap-1' })),
    replayCapturedRequest: vi.fn(async (_options: unknown) => JSON.stringify(REPLAY)),
    closeOwnedPages: vi.fn(async () => undefined),
    evaluateScript: vi.fn(),
    page: { goto: vi.fn() },
    context: { clearCookies: vi.fn() },
  };
}

describe('createBrowseSession', () => {
  it('exposes the narrow automation surface and nothing else', () => {
    const session = createBrowseSession(members());

    expect(Object.keys(session).sort()).toEqual(
      [
        'click',
        'closeOwnedPages',
        'download',
        'fill',
        'getNetworkRequest',
        'inspect',
        'launch',
        'listNetworkRequests',
        'navigate',
        'pressKey',
        'replayCapturedRequest',
        'screenshot',
        'snapshot',
        'waitFor',
      ].sort(),
    );
  });

  it('launches an extension profile browser and returns only the launch facts', async () => {
    const bound = members();

    const launched = await createBrowseSession(bound).launch({
      mode: 'extension',
      profileName: 'seo',
      url: 'https://app.ahrefs.com/user/login',
    });

    expect(bound.launch).toHaveBeenCalledWith({
      mode: 'extension',
      profileName: 'seo',
      url: 'https://app.ahrefs.com/user/login',
    });
    expect(launched).toEqual({
      browserId: 'browser-seo',
      pageId: 'page-1',
      mode: 'extension',
      url: 'https://app.ahrefs.com/user/login',
    });
  });

  it('refuses any other launch mode or a blank profile before launching', async () => {
    const bound = members();
    const session = createBrowseSession(bound);

    await expect(session.launch({ mode: 'playwright', profileName: 'seo' } as never)).rejects.toThrow('extension');
    await expect(session.launch({ mode: 'extension', profileName: ' ' })).rejects.toThrow('profile');
    expect(bound.launch).not.toHaveBeenCalled();
  });

  it('refuses a launch that did not end up in extension mode', async () => {
    const bound = members();
    bound.launch.mockResolvedValue(
      JSON.stringify({ browserId: 'b', pageId: 'p', mode: 'playwright', url: 'about:blank', warning: 'fell back' }),
    );

    await expect(createBrowseSession(bound).launch({ mode: 'extension', profileName: 'seo' })).rejects.toThrow(
      'extension',
    );
  });

  it('keeps a launch warning', async () => {
    const bound = members();
    bound.launch.mockResolvedValue(
      JSON.stringify({ browserId: 'b', pageId: 'p', mode: 'extension', url: 'about:blank', warning: 'slow start' }),
    );

    await expect(createBrowseSession(bound).launch({ mode: 'extension', profileName: 'seo' })).resolves.toMatchObject({
      warning: 'slow start',
    });
  });

  it('rejects a launch result it cannot read', async () => {
    const bound = members();
    bound.launch.mockResolvedValue('not json');

    await expect(createBrowseSession(bound).launch({ mode: 'extension', profileName: 'seo' })).rejects.toThrow();
  });

  it('passes navigation and snapshot options through and returns the text', async () => {
    const bound = members();
    const session = createBrowseSession(bound);

    await session.navigate({ url: 'https://app.ahrefs.com/x', pageId: 'page-1' });
    const text = await session.snapshot({ search: 'Export', fresh: true, pageId: 'page-1' });

    expect(bound.navigate).toHaveBeenCalledWith({ url: 'https://app.ahrefs.com/x', pageId: 'page-1' });
    expect(bound.snapshot).toHaveBeenCalledWith({ search: 'Export', fresh: true, pageId: 'page-1' });
    expect(text).toContain('uid=e290');
    await session.snapshot();
    expect(bound.snapshot).toHaveBeenLastCalledWith({});
  });

  it('returns one page image and passes only the page options through', async () => {
    const bound = members();
    const session = createBrowseSession(bound);

    await expect(
      session.screenshot({ pageId: 'page-1', fullPage: true, path: '/tmp/elsewhere.png' } as never),
    ).resolves.toEqual({ data: 'aGk=', mimeType: 'image/jpeg' });
    expect(bound.screenshot).toHaveBeenCalledWith({ pageId: 'page-1', fullPage: true, type: 'jpeg', quality: 70 });

    bound.screenshot.mockResolvedValueOnce({ text: 'Capture is restricted after sensitive input.', images: [] });
    await expect(session.screenshot()).rejects.toThrow('restricted after sensitive input');
  });

  it('forwards only target fields on click, fill and press', async () => {
    const bound = members();
    const session = createBrowseSession(bound);

    await session.click({ uid: 'e290', role: 'button', name: 'Export', exact: true, vmCommand: 'rm' } as never);
    await session.fill({ xpath: '//input', value: 'linear.app', pageId: 'page-1', path: '/etc/x' } as never);
    await session.pressKey({ key: 'Enter', pageId: 'page-1', delay: 5 } as never);

    expect(bound.click).toHaveBeenCalledWith({ uid: 'e290', role: 'button', name: 'Export', exact: true });
    expect(bound.fill).toHaveBeenCalledWith({ xpath: '//input', value: 'linear.app', pageId: 'page-1' });
    expect(bound.pressKey).toHaveBeenCalledWith({ key: 'Enter', pageId: 'page-1' });
  });

  it('fills without returning browser output', async () => {
    const bound = members();
    bound.fill.mockResolvedValueOnce('Filled');
    const session = createBrowseSession(bound);

    await expect(session.fill({ label: 'Body', value: 'x' })).resolves.toBeUndefined();
  });
  it('turns a wait into an element or text wait with a timeout', async () => {
    const bound = members();
    const session = createBrowseSession(bound);

    await session.waitFor({ selector: '[role=dialog]', timeoutMs: 5_000, pageId: 'page-1' });
    await session.waitFor({ text: 'Export ready' });

    expect(bound.waitFor).toHaveBeenNthCalledWith(1, {
      type: 'element',
      selector: '[role=dialog]',
      timeout: 5_000,
      pageId: 'page-1',
    });
    expect(bound.waitFor).toHaveBeenNthCalledWith(2, { type: 'text', text: 'Export ready' });
    await expect(session.waitFor({})).rejects.toThrow('selector or text');
    await expect(session.waitFor({ selector: 'a', text: 'b' })).rejects.toThrow('selector or text');
  });

  it('downloads a CSV and returns exactly the artifact facts, never a download URL', async () => {
    const bound = members();

    const download = await createBrowseSession(bound).download({
      uid: 'e290',
      pageId: 'page-1',
      timeoutMs: 30_000,
      maxBytes: 4_096,
      filename: 'content-gap',
      downloadDirectory: '/etc',
    } as never);

    expect(bound.download).toHaveBeenCalledWith({
      uid: 'e290',
      pageId: 'page-1',
      timeoutMs: 30_000,
      maxBytes: 4_096,
      filename: 'content-gap',
    });
    expect(download).toEqual(DOWNLOAD);
  });

  it('rejects a download result missing its facts', async () => {
    const bound = members();
    bound.download.mockResolvedValue(JSON.stringify({ path: '/x.csv' }));

    await expect(createBrowseSession(bound).download({ uid: 'e1' })).rejects.toThrow('download');
  });

  it('arms response capture with only the capture options and returns captured metadata, never the request list', async () => {
    const bound = members();
    bound.listNetworkRequests.mockResolvedValue(
      JSON.stringify({
        pageId: 'page-1',
        requestCount: 1,
        requests: [{ id: 'req-1', headers: { authorization: 'Bearer secret' }, postData: '{"a":1}' }],
        capture: {
          active: true,
          origin: 'https://app.ahrefs.com',
          urlPattern: '/v3/',
          maxResponseBodyBytes: 65536,
          generation: 0,
        },
        captured: [
          {
            id: 'cap-1',
            url: 'https://app.ahrefs.com/v3/report',
            method: 'GET',
            resourceType: 'XHR',
            status: 200,
            mimeType: 'application/json',
            state: 'complete',
            bytes: 12,
            headers: { cookie: 'x' },
          },
        ],
      }),
    );

    const listed = await createBrowseSession(bound).listNetworkRequests({
      captureResponseBodies: true,
      urlPattern: '/v3/',
      maxResponseBodyBytes: 65536,
      pageId: 'page-1',
      limit: 1,
      method: 'POST',
    } as never);

    expect(bound.listNetworkRequests).toHaveBeenCalledWith({
      captureResponseBodies: true,
      urlPattern: '/v3/',
      maxResponseBodyBytes: 65536,
      pageId: 'page-1',
    });
    expect(listed).toEqual({
      capture: {
        active: true,
        origin: 'https://app.ahrefs.com',
        urlPattern: '/v3/',
        maxResponseBodyBytes: 65536,
        generation: 0,
      },
      captured: [
        {
          id: 'cap-1',
          url: 'https://app.ahrefs.com/v3/report',
          method: 'GET',
          resourceType: 'XHR',
          status: 200,
          mimeType: 'application/json',
          state: 'complete',
          bytes: 12,
        },
      ],
    });
    expect(JSON.stringify(listed)).not.toContain('secret');
  });

  it('stops capture and reports it inactive when the browser returns no capture', async () => {
    const bound = members();
    bound.listNetworkRequests.mockResolvedValue(JSON.stringify({ pageId: 'page-1', requestCount: 0, requests: [] }));

    await expect(createBrowseSession(bound).listNetworkRequests({ captureResponseBodies: false })).resolves.toEqual({
      capture: { active: false },
      captured: [],
    });
    expect(bound.listNetworkRequests).toHaveBeenCalledWith({ captureResponseBodies: false });
  });

  it('reads one captured response, with its body only when asked', async () => {
    const bound = members();
    bound.getNetworkRequest.mockResolvedValue(
      JSON.stringify({
        id: 'cap-1',
        url: 'https://app.ahrefs.com/v3/report',
        method: 'GET',
        resourceType: 'XHR',
        status: 200,
        mimeType: 'application/json',
        state: 'complete',
        bytes: 12,
        responseBody: { outcome: 'ok', bytes: 12, text: '{"rows":[]}', extra: 'dropped' },
        headers: { cookie: 'x' },
      }),
    );

    const response = await createBrowseSession(bound).getNetworkRequest({
      requestId: 'cap-1',
      includeResponseBody: true,
      pageId: 'page-1',
      postData: 'x',
    } as never);

    expect(bound.getNetworkRequest).toHaveBeenCalledWith({
      requestId: 'cap-1',
      includeResponseBody: true,
      pageId: 'page-1',
    });
    expect(response).toEqual({
      id: 'cap-1',
      url: 'https://app.ahrefs.com/v3/report',
      method: 'GET',
      resourceType: 'XHR',
      status: 200,
      mimeType: 'application/json',
      state: 'complete',
      bytes: 12,
      responseBody: { outcome: 'ok', bytes: 12, text: '{"rows":[]}' },
    });
  });

  it('reads every body outcome the browser reports', async () => {
    const bound = members();
    const outcomes = [
      { outcome: 'pending' },
      { outcome: 'tooLarge', bytes: 70000, limit: 65536 },
      { outcome: 'unsupported', reason: 'The response is not JSON' },
      { outcome: 'unavailable', reason: 'The request failed' },
    ];
    for (const responseBody of outcomes) {
      bound.getNetworkRequest.mockResolvedValueOnce(
        JSON.stringify({ id: 'cap-2', url: 'u', method: 'GET', resourceType: 'XHR', state: 'complete', responseBody }),
      );
      await expect(
        createBrowseSession(bound).getNetworkRequest({ requestId: 'cap-2', includeResponseBody: true }),
      ).resolves.toMatchObject({ responseBody });
    }
  });

  it('refuses an ordinary request id, because those carry headers, and unreadable results', async () => {
    const bound = members();
    const session = createBrowseSession(bound);

    await expect(session.getNetworkRequest({ requestId: 'req-1', includeResponseBody: true })).rejects.toThrow('cap-');
    expect(bound.getNetworkRequest).not.toHaveBeenCalled();

    bound.getNetworkRequest.mockResolvedValue(JSON.stringify({ id: 'cap-1' }));
    await expect(session.getNetworkRequest({ requestId: 'cap-1' })).rejects.toThrow('network');
    bound.listNetworkRequests.mockResolvedValue('not json');
    await expect(session.listNetworkRequests()).rejects.toThrow();
  });

  it('passes the capture name and the replay fields through, and nothing else of the request', async () => {
    const bound = members();
    bound.listNetworkRequests.mockResolvedValue(
      JSON.stringify({
        pageId: 'page-1',
        requestCount: 0,
        requests: [],
        capture: { active: true, captureId: 'capture-12345678', origin: 'https://app.ahrefs.com', generation: 0 },
        captured: [
          {
            id: 'cap-1',
            url: 'https://app.ahrefs.com/v4/caLinkIntersect',
            method: 'POST',
            resourceType: 'XHR',
            state: 'complete',
            replayFields: [
              { field: 'json:/params/offset', value: 0, valueType: 'number', postData: 'x', headers: { cookie: 'x' } },
              { field: 'json:/cursor', value: 'secret-text', valueType: 'string' },
              { field: 'query:q', value: 'secret-text', valueType: 'numericString' },
              { field: 'json:/pad', value: 1.5, valueType: 'number' },
              { field: 'bad' },
            ],
          },
        ],
      }),
    );

    const listed = await createBrowseSession(bound).listNetworkRequests({
      captureResponseBodies: true,
      urlPattern: '/v4/',
      replayable: true,
      pageId: 'page-1',
    });

    expect(bound.listNetworkRequests).toHaveBeenCalledWith({
      captureResponseBodies: true,
      urlPattern: '/v4/',
      replayable: true,
      pageId: 'page-1',
    });
    expect(listed.capture).toMatchObject({ active: true, captureId: 'capture-12345678' });
    expect(listed.captured[0]!.replayFields).toEqual([
      { field: 'json:/params/offset', value: 0, valueType: 'number' },
      { field: 'json:/cursor', valueType: 'string' },
    ]);
    expect(JSON.stringify(listed)).not.toContain('secret-text');
    expect(JSON.stringify(listed)).not.toContain('postData');
    expect(JSON.stringify(listed)).not.toContain('cookie');
  });

  it('reports a failed cancellation of an in-flight replay when the capture is stopped, and nothing else', async () => {
    const bound = members();
    const session = createBrowseSession(bound);

    bound.listNetworkRequests.mockResolvedValueOnce(
      JSON.stringify({
        pageId: 'page-1',
        requestCount: 0,
        requests: [],
        capture: { active: false, cleanup: 'cancel-failed' },
      }),
    );
    await expect(session.listNetworkRequests({ captureResponseBodies: false })).resolves.toEqual({
      capture: { active: false, cleanup: 'cancel-failed' },
      captured: [],
    });

    bound.listNetworkRequests.mockResolvedValueOnce(
      JSON.stringify({ pageId: 'page-1', requestCount: 0, requests: [], capture: { active: false, cleanup: 'other' } }),
    );
    await expect(session.listNetworkRequests({ captureResponseBodies: false })).resolves.toEqual({
      capture: { active: false },
      captured: [],
    });
  });

  it('replays one captured page with only the five identifying fields and returns the page body directly', async () => {
    const bound = members();
    bound.replayCapturedRequest.mockResolvedValue(
      JSON.stringify({ ...REPLAY, headers: { cookie: 'x' }, url: 'https://x.test' }),
    );

    const result = await createBrowseSession(bound).replayCapturedRequest({
      pageId: 'page-1',
      captureId: 'capture-12345678',
      requestId: 'cap-1',
      field: 'json:/offset',
      value: 25,
      url: 'https://evil.test',
      headers: { cookie: 'x' },
      postData: 'x',
    } as never);

    expect(bound.replayCapturedRequest).toHaveBeenCalledWith({
      pageId: 'page-1',
      captureId: 'capture-12345678',
      requestId: 'cap-1',
      field: 'json:/offset',
      value: 25,
    });
    expect(result).toEqual(REPLAY);
  });

  it('reads every body outcome of a replay except pending, and rejects unreadable results', async () => {
    const bound = members();
    const session = createBrowseSession(bound);
    const input = { captureId: 'capture-12345678', requestId: 'cap-1', field: 'json:/offset', value: 25 };

    for (const responseBody of [
      { outcome: 'tooLarge', bytes: 2000000, limit: 1048576 },
      { outcome: 'unsupported', reason: 'The response is not JSON' },
      { outcome: 'unavailable', reason: 'The page answered HTTP 500' },
    ]) {
      bound.replayCapturedRequest.mockResolvedValueOnce(JSON.stringify({ ...REPLAY, responseBody }));
      await expect(session.replayCapturedRequest(input)).resolves.toMatchObject({ responseBody });
    }

    for (const broken of [
      { ...REPLAY, responseBody: { outcome: 'pending' } },
      { ...REPLAY, responseBody: undefined },
      { ...REPLAY, status: '200' },
      { ...REPLAY, used: -1 },
      { ...REPLAY, remaining: 1.5 },
      { ...REPLAY, value: null },
      { ...REPLAY, captureId: 4 },
      { ...REPLAY, requestId: 'req-1' },
    ]) {
      bound.replayCapturedRequest.mockResolvedValueOnce(JSON.stringify(broken));
      await expect(session.replayCapturedRequest(input), JSON.stringify(broken)).rejects.toThrow('replay');
    }
    bound.replayCapturedRequest.mockResolvedValueOnce('not json');
    await expect(session.replayCapturedRequest(input)).rejects.toThrow();
  });

  it('refuses to replay an ordinary request id without asking the browser', async () => {
    const bound = members();

    await expect(
      createBrowseSession(bound).replayCapturedRequest({
        captureId: 'capture-12345678',
        requestId: 'req-1',
        field: 'json:/offset',
        value: 25,
      }),
    ).rejects.toThrow('cap-');
    expect(bound.replayCapturedRequest).not.toHaveBeenCalled();
  });

  it('closes the pages the run owns', async () => {
    const bound = members();

    await createBrowseSession(bound).closeOwnedPages();

    expect(bound.closeOwnedPages).toHaveBeenCalledOnce();
  });

  it('fails clearly when the namespace lacks a method', async () => {
    const { download: _removed, ...partial } = members();

    await expect(createBrowseSession(partial).download({ uid: 'e1' })).rejects.toThrow('download');
  });
});

describe('createBrowseBinder', () => {
  function run(sessionId: string): PoCodemodeRun {
    return { sessionId, signal: new AbortController().signal, onDispose: vi.fn() };
  }

  function namespace(bound: ReturnType<typeof members>) {
    const bind = vi.fn((_run: PoCodemodeRun) => bound);
    return { namespace: { name: 'browser', summary: '', declarations: '', bind } as PoCodemodeNamespace, bind };
  }

  it('binds the caller own run to the shared browser namespace', async () => {
    const bound = members();
    const { namespace: browser, bind } = namespace(bound);
    const mine = run('s1');

    const session = createBrowseBinder(browser, 's1')(mine);
    await session.navigate({ url: 'https://app.ahrefs.com' });

    expect(bind).toHaveBeenCalledWith(mine);
    expect(bind.mock.calls[0]?.[0]).toBe(mine);
    expect(bound.navigate).toHaveBeenCalled();
  });

  it('refuses a run from another session', () => {
    const { namespace: browser, bind } = namespace(members());

    expect(() => createBrowseBinder(browser, 's1')(run('s2'))).toThrow('another session');
    expect(bind).not.toHaveBeenCalled();
  });

  it('refuses every run when the browser has no session', () => {
    const { namespace: browser, bind } = namespace(members());

    expect(() => createBrowseBinder(browser, undefined)(run('s1'))).toThrow('session');
    expect(bind).not.toHaveBeenCalled();
  });

  it('lets a run without operation hooks look but not act, and a hooked run do both', async () => {
    const bound = members();
    const { namespace: browser } = namespace(bound);
    const bindRun = createBrowseBinder(browser, 's1');

    const looking = bindRun(run('s1'));
    await looking.navigate({ url: 'https://example.test' });
    await looking.snapshot();
    expect(bound.snapshot).toHaveBeenCalledWith({ peek: true });
    await looking.screenshot();
    await looking.waitFor({ text: 'Ready' });
    await looking.closeOwnedPages();
    await expect(looking.launch({ mode: 'extension', profileName: 'seo' })).rejects.toThrow('read-only');
    await expect(looking.click({ uid: 'e1' })).rejects.toThrow('read-only');
    await expect(looking.fill({ uid: 'e1', value: 'x' })).rejects.toThrow('read-only');
    await expect(looking.pressKey({ key: 'Enter' })).rejects.toThrow('read-only');
    await expect(looking.download({ uid: 'e1' })).rejects.toThrow('read-only');
    await expect(looking.listNetworkRequests()).rejects.toThrow('read-only');
    await expect(looking.getNetworkRequest({ requestId: 'cap-1' })).rejects.toThrow('read-only');
    await expect(
      looking.replayCapturedRequest({ captureId: 'c', requestId: 'cap-1', field: 'json:/offset', value: 1 }),
    ).rejects.toThrow('read-only');
    for (const name of ['launch', 'click', 'fill', 'pressKey', 'download', 'listNetworkRequests'] as const) {
      expect(bound[name]).not.toHaveBeenCalled();
    }

    const acting = bindRun({
      ...run('s1'),
      operation: async (_call, perform) => ({ value: await perform([]), notes: [] }),
    });
    await acting.click({ uid: 'e1' });
    expect(bound.click).toHaveBeenCalledWith({ uid: 'e1' });
  });
});

it('forwards only a named shared extension launch and rejects a simultaneous profile', async () => {
  const bound = members();
  const session = createBrowseSession(bound);
  await session.launch({ mode: 'extension', resource: 'search' });
  expect(bound.launch).toHaveBeenCalledWith({ mode: 'extension', resource: 'search' });
  await expect(session.launch({ mode: 'extension', resource: 'search', profileName: 'seo' } as never)).rejects.toThrow(
    /without a profile/u,
  );
  await expect(session.launch({ mode: 'extension', resource: 'search', proxy: true } as never)).rejects.toThrow(
    /conflicts/u,
  );
  expect(bound.launch).toHaveBeenCalledOnce();
});

it('stops a cancelled session between element inspection and capture', async () => {
  const controller = new AbortController();
  const screenshot = vi.fn();
  const inspectElement = vi.fn(() => new Promise<string>(() => undefined));
  const session = createBrowseSession({ inspectElement, screenshot }, false, controller.signal);
  const capture = session.screenshot({ pageId: 'page', ref: 'a'.repeat(36) });
  controller.abort(new Error('session ended'));
  await expect(capture).rejects.toThrow('session ended');
  expect(inspectElement).toHaveBeenCalledOnce();
  expect(screenshot).not.toHaveBeenCalled();
});
