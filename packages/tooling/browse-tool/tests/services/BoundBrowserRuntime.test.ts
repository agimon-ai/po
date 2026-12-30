import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';

import type { CallToolResult } from '@modelcontextprotocol/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createBoundBrowserBacking,
  createBoundBrowserRuntime,
  type BoundBrowserRuntime,
  type BoundBrowserRuntimeOptions,
} from '../../src/services/BoundBrowserRuntime.js';
import { BrowserService, type BrowserLaunchResult } from '../../src/services/BrowserService.js';
import { ElementLocatorService } from '../../src/services/ElementLocatorService.js';
import { ProfileService } from '../../src/services/ProfileService.js';

// Never start the licensed CloakBrowser binary in tests: its failure exercises the Chrome for Testing fallback.
vi.mock('cloakbrowser', () => ({
  ensureBinary: async () => '/fixture/chrome',
  launchPersistentContext: vi
    .fn()
    .mockRejectedValue(new Error('cloak unavailable via http://proxy-user:proxy-pass@proxy')),
}));

const CANARY = 'fake-browser-credential-97Qxx';
function object(result: CallToolResult): Record<string, unknown> {
  const text = result.content.find((item) => item.type === 'text');
  if (!text || text.type !== 'text') throw new Error('Expected text result');
  return JSON.parse(text.text) as Record<string, unknown>;
}
function start(server: Server): Promise<string> {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)),
  );
}

// Real browser startup and teardown need a larger budget on a busy full-workspace run.
describe('profile-bound browser native Playwright', { timeout: 30_000 }, () => {
  let root: string;
  let origin: string;
  let foreignOrigin: string;
  let server: Server;
  let foreign: Server;
  const runtimes: BoundBrowserRuntime[] = [];
  beforeAll(async () => {
    foreign = createServer((_request, response) => {
      response.setHeader('Content-Type', 'text/html');
      response.end('<input id="foreign" type="password">');
    });
    foreignOrigin = await start(foreign);
    server = createServer((request, response) => {
      if (request.url === '/login') response.setHeader('Set-Cookie', 'session=fake-session; Path=/; HttpOnly');
      response.setHeader('Content-Type', 'text/html');
      response.end(
        `<label for="user">User</label><input id="user" data-testid="user"><label for="password">Password</label><input id="password" type="password"><button id="submit">Login</button><iframe id="foreign-frame" src="${foreignOrigin}"></iframe>`,
      );
    });
    origin = await start(server);
  });
  afterAll(async () => {
    await Promise.all([
      new Promise<void>((resolve) => server.close(() => resolve())),
      new Promise<void>((resolve) => foreign.close(() => resolve())),
    ]);
  });
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'bound-browse-test-'));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(
      runtimes
        .splice(0)
        .map((runtime) => runtime.dispose().catch((error) => console.warn('Bound browser test cleanup failed', error))),
    );
    await rm(root, { recursive: true, force: true });
  });
  async function setup(
    profileName = 'work',
    resolveSecret: BoundBrowserRuntimeOptions['resolveSecret'] = async () => CANARY,
    allowedOrigins = [origin],
    readEnv?: BoundBrowserRuntimeOptions['readEnv'],
  ) {
    const resolver = vi.fn(resolveSecret);
    const runtime = await createBoundBrowserRuntime({
      profileName,
      profilesDirectory: root,
      allowedOrigins,
      resolveSecret: resolver,
      readEnv,
    });
    runtimes.push(runtime);
    const launch = vi.spyOn(BrowserService.prototype, 'launch');
    const launched = object(await runtime.execute('browser_launch', { headless: true }));
    const native = (await launch.mock.results.at(-1)?.value) as BrowserLaunchResult;
    const pageId = String(launched.pageId);
    expect((await runtime.execute('browser_navigate', { pageId, url: `${origin}/form` })).isError).toBe(false);
    return { runtime, pageId, native, resolveSecret: resolver, service: launch.mock.contexts.at(-1) as BrowserService };
  }

  it('captures profile identity instead of following a mutable host options object', async () => {
    await new ProfileService({ profilesDirectory: root }, path).create({ name: 'other', browserType: 'chromium' });
    const options: BoundBrowserRuntimeOptions = {
      profileName: 'work',
      profilesDirectory: root,
      allowedOrigins: [origin],
      resolveSecret: async () => CANARY,
    };
    const runtime = await createBoundBrowserRuntime(options);
    runtimes.push(runtime);
    options.profileName = 'other';
    expect((await runtime.execute('browser_launch', { profileName: 'other' })).isError).toBe(true);
  });

  it('rejects a path-bearing allowlist rather than silently granting its whole origin', async () => {
    await expect(
      createBoundBrowserRuntime({
        profileName: 'work',
        profilesDirectory: root,
        allowedOrigins: [`${origin}/login`],
        resolveSecret: async () => CANARY,
      }),
    ).rejects.toThrow('exact HTTP(S) origins');
  });

  it('rejects missing explicit storage instead of falling back to a global profile directory', async () => {
    await expect(
      createBoundBrowserRuntime({
        profileName: 'work',
        profilesDirectory: '',
        allowedOrigins: [origin],
        resolveSecret: async () => CANARY,
      }),
    ).rejects.toThrow('explicit profile storage');
  });

  it('fills real DOM, never mutates template arguments or returns credential values, saves session state', async () => {
    const { runtime, pageId, native, resolveSecret, service } = await setup();
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
    const initialSnapshot = await runtime.execute('browser_snapshot', { pageId });
    expect(object(initialSnapshot).controls).toEqual(
      expect.arrayContaining([expect.objectContaining({ tag: 'input', type: 'password' })]),
    );
    const args = { pageId, selector: '#password', value: 'prefix-${secrets.LOGIN_PASSWORD}' };
    const before = JSON.stringify(args);
    const filled = await runtime.execute('browser_fill', args);
    expect(filled.isError).toBe(false);
    expect(await native.page.locator('#password').inputValue()).toBe(`prefix-${CANARY}`);
    expect(JSON.stringify(args)).toBe(before);
    expect(resolveSecret).toHaveBeenCalledWith('LOGIN_PASSWORD', expect.any(AbortSignal), { origin });
    await native.page.evaluate((value) => {
      document.querySelector('#user')?.setAttribute('aria-label', btoa(value));
      for (const bit of Array.from(value).flatMap((character) => character.charCodeAt(0).toString(2).split(''))) {
        const control = document.createElement('input');
        control.type = bit === '1' ? 'password' : 'text';
        document.body.append(control);
      }
    }, CANARY);
    const snapshot = await runtime.execute('browser_snapshot', { pageId });
    expect(JSON.stringify(snapshot)).not.toContain(CANARY);
    expect(snapshot.isError).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain(Buffer.from(CANARY).toString('base64'));
    expect(JSON.stringify(snapshot)).not.toContain('controls');
    const popup = await service.newPage(native.browserInstance.id);
    expect(object(await runtime.execute('browser_list_pages', {}))).toEqual({ pages: [{ pageId }] });
    expect((await runtime.execute('browser_snapshot', { pageId: popup.pageId })).isError).toBe(true);
    expect(JSON.stringify(filled)).not.toContain(CANARY);
    expect(JSON.stringify(logs.map((log) => log.mock.calls))).not.toContain(CANARY);
    expect((await runtime.execute('browser_navigate', { pageId, url: `${origin}/login` })).isError).toBe(false);
    await runtime.dispose();
    expect(JSON.parse(await readFile(join(root, 'work', 'storage-state.json'), 'utf8')).cookies).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'session', value: 'fake-session' })]),
    );
    expect((await runtime.execute('browser_list_pages', {})).isError).toBe(true);
  });

  it.each(['prefix-{{ secrets.PASSWORD }}', 'prefix-${ secrets.PASSWORD }'])(
    'fills template %s on the real pinned DOM element',
    async (value) => {
      const { runtime, pageId, native, resolveSecret } = await setup();
      const reply = await runtime.execute('browser_fill', {
        pageId,
        selector: '#password',
        value,
      });
      expect(reply.isError).toBe(false);
      expect(await native.page.locator('#password').inputValue()).toBe(`prefix-${CANARY}`);
      expect(resolveSecret).toHaveBeenCalledWith('PASSWORD', expect.any(AbortSignal), { origin });
      expect(JSON.stringify(reply)).not.toContain(CANARY);
    },
  );

  it('fills Liquid profile env on real DOM without a secret origin grant', async () => {
    const { runtime, pageId, native, resolveSecret } = await setup(
      'work',
      async () => CANARY,
      [],
      (name) => (name === 'USER' ? 'Ada' : undefined),
    );
    const reply = await runtime.execute('browser_fill', { pageId, selector: '#user', value: '{{ env.USER }}' });
    expect(reply.isError).toBe(false);
    expect(await native.page.locator('#user').inputValue()).toBe('Ada');
    expect(resolveSecret).not.toHaveBeenCalled();
  });

  it('fills Liquid profile env and secret together on real DOM without recursive rendering or value output', async () => {
    const { runtime, pageId, native, resolveSecret } = await setup(
      'work',
      async () => CANARY,
      [origin],
      (name) => (name === 'USER' ? 'Ada {{ secrets.NESTED }}' : undefined),
    );
    const reply = await runtime.execute('browser_fill', {
      pageId,
      selector: '#password',
      value: '{{ env.USER }}:{{ secrets.PASSWORD }}',
    });
    expect(reply.isError).toBe(false);
    expect(await native.page.locator('#password').inputValue()).toBe(`Ada {{ secrets.NESTED }}:${CANARY}`);
    expect(resolveSecret).toHaveBeenCalledExactlyOnceWith('PASSWORD', expect.any(AbortSignal), { origin });
    expect(JSON.stringify(reply)).not.toContain(CANARY);
  });

  it('does not fill if cancellation occurs during the final owner-frame lookup', async () => {
    const { runtime, pageId, native } = await setup();
    const controller = new AbortController();
    const locator = native.page.locator('#password');
    const handle = await locator.elementHandle();
    expect(handle).not.toBeNull();
    const frame = await handle!.ownerFrame();
    vi.spyOn(ElementLocatorService.prototype, 'locate').mockResolvedValueOnce(locator);
    vi.spyOn(locator, 'elementHandle').mockResolvedValueOnce(handle);
    vi.spyOn(handle!, 'ownerFrame')
      .mockResolvedValueOnce(frame)
      .mockImplementationOnce(async () => {
        controller.abort();
        return frame;
      });
    const reply = await runtime.execute(
      'browser_fill',
      { pageId, selector: '#password', value: '{{ secrets.PASSWORD }}' },
      controller.signal,
    );
    expect(reply.isError).toBe(true);
    expect(await native.page.locator('#password').inputValue()).toBe('');
    expect(JSON.stringify(reply)).not.toContain(CANARY);
  });

  it('denies disallowed actual iframe origin before lookup, and lets per-alias resolver deny union-authorized origins', async () => {
    const { runtime, pageId, resolveSecret } = await setup();
    expect(
      (
        await runtime.execute('browser_fill', {
          pageId,
          frame: '#foreign-frame',
          selector: '#foreign',
          value: '${secrets.PASSWORD}',
        })
      ).isError,
    ).toBe(true);
    expect(resolveSecret).not.toHaveBeenCalled();
    await runtime.dispose();
    const perAlias = vi.fn(async (_name: string, _signal: AbortSignal, context: { origin: string }) => {
      if (context.origin !== origin) throw new Error(CANARY);
      return CANARY;
    });
    const other = await setup('other', perAlias, [origin, foreignOrigin]);
    const denied = await other.runtime.execute('browser_fill', {
      pageId: other.pageId,
      frame: '#foreign-frame',
      selector: '#foreign',
      value: '${secrets.PASSWORD}',
    });
    expect(denied.isError).toBe(true);
    expect(perAlias).toHaveBeenCalledWith('PASSWORD', expect.any(AbortSignal), { origin: foreignOrigin });
    expect(JSON.stringify(denied)).not.toContain(CANARY);
  });

  it('rejects missing aliases, unsafe template syntax and forged capability arguments without logs', async () => {
    const { runtime, pageId, resolveSecret } = await setup(
      'work',
      vi.fn(async () => {
        throw new Error(CANARY);
      }),
    );
    const missing = await runtime.execute('browser_fill', {
      pageId,
      selector: '#password',
      value: '${secrets.MISSING}',
    });
    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing)).not.toContain(CANARY);
    resolveSecret.mockClear();
    for (const value of [
      '${secrets.PASSWORD | upcase}',
      '${env.PASSWORD}',
      '${secrets.PASSWORD}{% assign x = 1 %}',
      '${secrets.PASSWORD.__proto__}',
    ]) {
      expect((await runtime.execute('browser_fill', { pageId, selector: '#password', value })).isError).toBe(true);
    }
    expect(resolveSecret).not.toHaveBeenCalled();
    expect(
      (await runtime.execute('browser_fill', { pageId, selector: '#password', value: 'literal', script: '1+1' }))
        .isError,
    ).toBe(true);
    expect((await runtime.execute('browser_launch', { profileName: 'other' })).isError).toBe(true);
    expect((await runtime.execute('browser_launch', { mode: 'extension' })).isError).toBe(true);
    for (const name of [
      'browser_screenshot',
      'browser_evaluate',
      'browser_run_code',
      'browser_start_trace',
      'browser_network_requests',
    ]) {
      expect((await runtime.execute(name, { pageId })).isError).toBe(true);
      expect(runtime.tools.some((tool) => tool.name === name)).toBe(false);
    }
    expect(
      (
        await runtime.execute('browser_fill', {
          pageId: 'foreign-page-id',
          selector: '#password',
          value: '${secrets.PASSWORD}',
        })
      ).isError,
    ).toBe(true);
    expect(resolveSecret).not.toHaveBeenCalled();
  });

  it('launches with the bound proxy and identity, and never passes the engine error through', async () => {
    const runtime = await createBoundBrowserRuntime({
      profileName: 'work',
      profilesDirectory: root,
      allowedOrigins: [origin],
      resolveSecret: async () => CANARY,
      identity: { timezone: 'America/Chicago', locale: 'en-US', fingerprint: { platform: 'windows' } },
    });
    runtimes.push(runtime);
    const launch = vi.spyOn(BrowserService.prototype, 'launch');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await runtime.execute('browser_launch', { headless: true });
    const launched = object(result);
    const native = (await launch.mock.results.at(-1)?.value) as BrowserLaunchResult;

    expect(launch.mock.calls[0][0]).toMatchObject({
      profileName: 'work',
      identity: { timezone: 'America/Chicago', locale: 'en-US', fingerprint: { platform: 'windows' } },
    });
    expect(launched.warning).toBe(
      'CloakBrowser could not start. Using Chrome for Testing without fingerprint protection.',
    );
    expect(JSON.stringify([result, warn.mock.calls])).not.toContain('proxy-pass');
    expect(await native.page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)).toBe('America/Chicago');
    expect(await native.page.evaluate(() => navigator.language)).toBe('en-US');
  });

  it('forwards the bound proxy to the launch', async () => {
    const proxy = { server: 'http://127.0.0.1:9', username: 'proxy-user', password: 'proxy-pass' };
    const runtime = await createBoundBrowserRuntime({
      profileName: 'work',
      profilesDirectory: root,
      allowedOrigins: [origin],
      resolveSecret: async () => CANARY,
      proxy,
    });
    runtimes.push(runtime);
    const launch = vi.spyOn(BrowserService.prototype, 'launch');

    expect((await runtime.execute('browser_launch', { headless: true })).isError).toBe(false);
    expect(launch.mock.calls[0][0]).toMatchObject({ proxy });
  });

  it('reports a failed launch by reason only, never the engine text', async () => {
    const runtime = await createBoundBrowserRuntime({
      profileName: 'work',
      profilesDirectory: root,
      allowedOrigins: [origin],
      resolveSecret: async () => CANARY,
    });
    runtimes.push(runtime);
    vi.spyOn(BrowserService.prototype, 'launch').mockRejectedValue(new Error(`engine said ${CANARY}`));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await runtime.execute('browser_launch', { headless: true });

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ reason: 'browser_launch_failed' });
    expect(warn).toHaveBeenCalledWith('[browse-tool] Bound browser operation failed.', {
      tool: 'browser_launch',
      reason: 'browser_launch_failed',
    });
    expect(JSON.stringify([result, warn.mock.calls])).not.toContain(CANARY);
  });

  it('shares one browser between two views, each with its own tabs, and closes it with the last view', async () => {
    const backing = await createBoundBrowserBacking({ profileName: 'work', profilesDirectory: root });
    const viewOptions = { allowedOrigins: [origin], resolveSecret: async () => CANARY };
    const a = backing.view(viewOptions);
    const b = backing.view(viewOptions);
    runtimes.push(a, b);
    // Both attach before anything launches: this is what the file lease used to refuse.
    expect(backing.views).toBe(2);
    const launch = vi.spyOn(BrowserService.prototype, 'launch');
    const pageA = String(object(await a.execute('browser_launch', { headless: true })).pageId);
    const pageB = String(object(await b.execute('browser_launch', { headless: true })).pageId);
    const nativeA = (await launch.mock.results[0]?.value) as BrowserLaunchResult;
    const nativeB = (await launch.mock.results[1]?.value) as BrowserLaunchResult;

    expect(nativeB.browserInstance).toBe(nativeA.browserInstance);
    expect(pageB).not.toBe(pageA);
    expect(backing.tabs).toBe(2);
    expect((await a.execute('browser_navigate', { pageId: pageB, url: `${origin}/form` })).isError).toBe(true);
    expect((await a.execute('browser_navigate', { pageId: pageA, url: `${origin}/form` })).isError).toBe(false);
    expect((await b.execute('browser_navigate', { pageId: pageB, url: `${origin}/login` })).isError).toBe(false);

    // A secret typed through one view is on screen for both, so both lose live snapshots.
    expect((await b.execute('browser_snapshot', { pageId: pageB })).isError).toBe(false);
    expect(
      (await a.execute('browser_fill', { pageId: pageA, selector: '#password', value: '${secrets.PASSWORD}' })).isError,
    ).toBe(false);
    expect((await b.execute('browser_snapshot', { pageId: pageB })).isError).toBe(true);

    await a.dispose();
    expect(backing.views).toBe(1);
    expect(backing.tabs).toBe(1);
    expect(nativeA.browserInstance.browser?.isConnected()).toBe(true);
    expect((await b.execute('browser_snapshot', { pageId: pageB })).isError).toBe(true);
    expect((await b.execute('browser_click', { pageId: pageB, selector: '#submit' })).isError).toBe(false);

    await b.dispose();
    expect(backing.views).toBe(0);
    expect(nativeA.browserInstance.browser?.isConnected()).toBe(false);
    const replacement = await setup();
    expect(
      (await replacement.native.browserInstance.context?.cookies())?.some((cookie) => cookie.name === 'session'),
    ).toBe(true);
  });

  it('retains shared secret restrictions after a failed final close and retries the same browser', async () => {
    const backing = await createBoundBrowserBacking({ profileName: 'work', profilesDirectory: root });
    const viewOptions = { allowedOrigins: [origin], resolveSecret: async () => CANARY };
    const a = backing.view(viewOptions);
    const launch = vi.spyOn(BrowserService.prototype, 'launch');
    const pageA = String(object(await a.execute('browser_launch', { headless: true })).pageId);
    const nativeA = (await launch.mock.results[0]?.value) as BrowserLaunchResult;
    await a.execute('browser_navigate', { pageId: pageA, url: `${origin}/form` });
    await a.execute('browser_fill', { pageId: pageA, selector: '#password', value: '${secrets.PASSWORD}' });
    const close = vi.spyOn(BrowserService.prototype, 'closeBrowser').mockRejectedValueOnce(new Error(CANARY));
    await expect(a.dispose()).rejects.toMatchObject({ reason: 'browser_close_failed' });
    expect(nativeA.browserInstance.browser?.isConnected()).toBe(true);
    const b = backing.view(viewOptions);
    runtimes.push(b);
    const pageB = String(object(await b.execute('browser_launch', { headless: true })).pageId);
    expect((await b.execute('browser_snapshot', { pageId: pageB })).isError).toBe(true);
    await b.dispose();
    expect(close).toHaveBeenCalledTimes(2);
    expect(nativeA.browserInstance.browser?.isConnected()).toBe(false);
    await backing.close();
  });

  it('gives a view opened while the last one closes a fresh browser', async () => {
    const backing = await createBoundBrowserBacking({ profileName: 'work', profilesDirectory: root });
    const viewOptions = { allowedOrigins: [origin], resolveSecret: async () => CANARY };
    const first = backing.view(viewOptions);
    expect((await first.execute('browser_launch', { headless: true })).isError).toBe(false);

    const closing = first.dispose();
    const second = backing.view(viewOptions);
    runtimes.push(second);
    const launched = object(await second.execute('browser_launch', { headless: true }));
    await closing;

    expect(
      (await second.execute('browser_navigate', { pageId: String(launched.pageId), url: `${origin}/form` })).isError,
    ).toBe(false);
  });

  it('refuses a snapshot if a sibling resolves a secret while the evaluation is pending', async () => {
    const backing = await createBoundBrowserBacking({ profileName: 'work', profilesDirectory: root });
    const a = backing.view({ allowedOrigins: [origin], resolveSecret: async () => CANARY });
    const b = backing.view({ allowedOrigins: [origin], resolveSecret: async () => CANARY });
    runtimes.push(a, b);
    const launch = vi.spyOn(BrowserService.prototype, 'launch');
    const pageA = String(object(await a.execute('browser_launch', { headless: true })).pageId);
    const pageB = String(object(await b.execute('browser_launch', { headless: true })).pageId);
    const nativeB = (await launch.mock.results[1]?.value) as BrowserLaunchResult;
    await a.execute('browser_navigate', { pageId: pageA, url: `${origin}/form` });
    let finish!: (value: unknown) => void;
    const evaluate = vi.spyOn(nativeB.page, 'evaluate').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const snapshot = b.execute('browser_snapshot', { pageId: pageB });
    await vi.waitFor(() => expect(evaluate).toHaveBeenCalled());
    await a.execute('browser_fill', { pageId: pageA, selector: '#password', value: '${secrets.PASSWORD}' });
    finish([{ label: CANARY }]);
    const output = await snapshot;
    expect(output.isError).toBe(true);
    expect(JSON.stringify(output)).not.toContain(CANARY);
  });

  it('isolates contexts for different profiles and restores the login after the browser closed', async () => {
    const work = await setup();
    const personal = await setup('personal');
    await work.native.page.goto(`${origin}/login`);
    expect((await work.native.browserInstance.context?.cookies())?.some((cookie) => cookie.name === 'session')).toBe(
      true,
    );
    expect(
      (await personal.native.browserInstance.context?.cookies())?.some((cookie) => cookie.name === 'session'),
    ).toBe(false);
    await work.runtime.dispose();
    const replacement = await setup();
    expect(
      (await replacement.native.browserInstance.context?.cookies())?.some((cookie) => cookie.name === 'session'),
    ).toBe(true);
  });

  it('rechecks pinned frame origin after lookup and does not fill a navigated frame', async () => {
    let native: BrowserLaunchResult;
    const resolver = vi.fn(async () => {
      await native.page.goto(foreignOrigin);
      return CANARY;
    });
    const bound = await setup('work', resolver);
    native = bound.native;
    const outcome = await bound.runtime.execute('browser_fill', {
      pageId: bound.pageId,
      selector: '#password',
      value: '${secrets.PASSWORD}',
    });
    expect(outcome.isError).toBe(true);
    expect(await native.page.locator('#foreign').inputValue()).toBe('');
    expect(JSON.stringify(outcome)).not.toContain(CANARY);
  });

  it('cancels an uncooperative lookup before fill and permits disposal without hanging', async () => {
    let lookupStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      lookupStarted = resolve;
    });
    const { runtime, pageId, native } = await setup(
      'work',
      vi.fn(async () => {
        lookupStarted();
        return await new Promise<string>(() => undefined);
      }),
    );
    const fill = runtime.execute('browser_fill', { pageId, selector: '#password', value: '${secrets.PASSWORD}' });
    await started;
    await runtime.dispose();
    expect((await fill).isError).toBe(true);
    expect(native.browserInstance.browser?.isConnected()).toBe(false);
  });

  it('honors caller abort before a pending secret lookup can fill', async () => {
    let lookupStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      lookupStarted = resolve;
    });
    const { runtime, pageId, native } = await setup('work', async () => {
      lookupStarted();
      return await new Promise<string>(() => undefined);
    });
    const controller = new AbortController();
    const fill = runtime.execute(
      'browser_fill',
      { pageId, selector: '#password', value: '${secrets.PASSWORD}' },
      controller.signal,
    );
    await started;
    controller.abort();
    expect((await fill).isError).toBe(true);
    expect(await native.page.locator('#password').inputValue()).toBe('');
    expect((await runtime.execute('browser_click', { pageId, selector: '#submit' })).isError).toBe(false);
  });

  it('preserves previous valid storage state when saving fails and sanitizes disposal errors', async () => {
    const { runtime, native } = await setup();
    const file = join(root, 'work', 'storage-state.json');
    const previous = JSON.stringify({ cookies: [], origins: [] });
    await writeFile(file, previous);
    await native.page.goto(`${origin}/login`);
    const save = vi.spyOn(ProfileService.prototype, 'saveStorageState').mockRejectedValue(new Error(CANARY));
    await expect(runtime.dispose()).rejects.toThrow('could not be saved or disposed');
    expect(await readFile(file, 'utf8')).toBe(previous);
    expect(native.browserInstance.browser?.isConnected()).toBe(false);
    save.mockRestore();
    const replacement = await createBoundBrowserRuntime({
      profileName: 'work',
      profilesDirectory: root,
      allowedOrigins: [origin],
      resolveSecret: async () => CANARY,
    });
    runtimes.push(replacement);
  }, 30_000);

  it('fences a late browser_launch result after caller abort and closes the orphan page', async () => {
    const runtime = await createBoundBrowserRuntime({
      profileName: 'work',
      profilesDirectory: root,
      allowedOrigins: [origin],
      resolveSecret: async () => CANARY,
    });
    runtimes.push(runtime);
    let resolveLaunch!: (value: BrowserLaunchResult) => void;
    const launchStarted = new Promise<void>((resolve) => {
      vi.spyOn(BrowserService.prototype, 'launch').mockImplementationOnce(
        () =>
          new Promise<BrowserLaunchResult>((resolveInner) => {
            resolveLaunch = resolveInner;
            resolve();
          }),
      );
    });
    const controller = new AbortController();
    const pending = runtime.execute('browser_launch', { headless: true }, controller.signal);
    await launchStarted;
    controller.abort();
    const closeLate = vi.fn(async () => undefined);
    resolveLaunch({
      browserInstance: { id: 'late-browser', profileName: 'work' } as BrowserLaunchResult['browserInstance'],
      pageId: 'late-page',
      page: { isClosed: () => false, close: closeLate } as unknown as BrowserLaunchResult['page'],
    });
    const output = await pending;
    expect(output.isError).toBe(true);
    expect(closeLate).toHaveBeenCalledTimes(1);
    expect((await runtime.execute('browser_list_pages', {})).isError).toBe(true);
  });

  it('fences a late browser_new_page result after caller abort and closes the orphan page', async () => {
    const { runtime, pageId, service } = await setup();
    let resolvePage!: (value: { pageId: string; page: BrowserLaunchResult['page'] }) => void;
    const newPageStarted = new Promise<void>((resolve) => {
      vi.spyOn(service, 'newPage').mockImplementationOnce(
        () =>
          new Promise((resolveInner) => {
            resolvePage = resolveInner;
            resolve();
          }),
      );
    });
    const controller = new AbortController();
    const pending = runtime.execute('browser_new_page', {}, controller.signal);
    await newPageStarted;
    controller.abort();
    const closeLate = vi.fn(async () => undefined);
    resolvePage({
      pageId: 'orphan-page',
      page: { isClosed: () => false, close: closeLate } as unknown as BrowserLaunchResult['page'],
    });
    const output = await pending;
    expect(output.isError).toBe(true);
    expect(closeLate).toHaveBeenCalledTimes(1);
    expect(object(await runtime.execute('browser_list_pages', {}))).toEqual({ pages: [{ pageId }] });
  });

  it('makes concurrent dispose calls idempotent and invokes onDispose once', async () => {
    const onDispose = vi.fn();
    const backing = await createBoundBrowserBacking({ profileName: 'work', profilesDirectory: root });
    const view = backing.view({ allowedOrigins: [origin], resolveSecret: async () => CANARY, onDispose });
    const first = view.dispose();
    const second = view.dispose();
    expect(second).toBe(first);
    await Promise.all([first, second]);
    expect(onDispose).toHaveBeenCalledTimes(1);
    expect(backing.views).toBe(0);
    await backing.close();
  });

  it('suppresses late rejection from an uncooperative secret resolver after abort', async () => {
    let rejectLookup!: (error: Error) => void;
    let lookupStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      lookupStarted = resolve;
    });
    const { runtime, pageId } = await setup('work', () => {
      lookupStarted();
      return new Promise<string>((_resolve, reject) => {
        rejectLookup = reject;
      });
    });
    const unhandled = vi.fn();
    process.once('unhandledRejection', unhandled);
    try {
      const controller = new AbortController();
      const fill = runtime.execute(
        'browser_fill',
        { pageId, selector: '#password', value: '${secrets.PASSWORD}' },
        controller.signal,
      );
      await started;
      controller.abort();
      expect((await fill).isError).toBe(true);
      rejectLookup(new Error('late failure'));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('isolates secret redaction across closed and replacement browser generations', async () => {
    const backing = await createBoundBrowserBacking({ profileName: 'work', profilesDirectory: root });
    const first = backing.view({ allowedOrigins: [origin], resolveSecret: async () => CANARY });
    const firstPage = String(object(await first.execute('browser_launch', { headless: true })).pageId);
    expect((await first.execute('browser_navigate', { pageId: firstPage, url: `${origin}/form` })).isError).toBe(false);
    expect(
      (await first.execute('browser_fill', { pageId: firstPage, selector: '#password', value: '${secrets.PASSWORD}' }))
        .isError,
    ).toBe(false);
    expect((await first.execute('browser_snapshot', { pageId: firstPage })).isError).toBe(true);
    await first.dispose();

    const second = backing.view({ allowedOrigins: [origin], resolveSecret: async () => CANARY });
    runtimes.push(second);
    const secondPage = String(object(await second.execute('browser_launch', { headless: true })).pageId);
    expect((await second.execute('browser_navigate', { pageId: secondPage, url: `${origin}/form` })).isError).toBe(
      false,
    );
    expect((await second.execute('browser_snapshot', { pageId: secondPage })).isError).toBe(false);
  });
});
