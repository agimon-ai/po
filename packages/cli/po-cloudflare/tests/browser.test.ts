// The session browser over a faked Browser Rendering binding: policy, quota, deadline, caps, one browser.
import { describe, expect, it, vi } from 'vitest';

import {
  cloudBrowser,
  createCloudBrowser,
  MAX_CAPTURE_BYTES,
  MAX_SCREENSHOT_BYTES,
  serialQueue,
  type BrowserLauncher,
  type BrowserQuota,
  type RenderBrowser,
  type RenderPage,
  type RenderRequest,
} from '../src/composition/browser';
import type { PoWorkerEnv } from '../src/composition/poSessionObject';

it('returns the original failure to the caller and releases the next browser task', async () => {
  const enqueue = serialQueue();
  const pending = Promise.withResolvers<void>();
  const error = new Error('Navigation failed');
  const first = enqueue(() => pending.promise);
  const next = vi.fn(async () => 'ready');
  const second = enqueue(next);
  await Promise.resolve();
  expect(next).not.toHaveBeenCalled();
  pending.reject(error);
  await expect(first).rejects.toBe(error);
  await expect(second).resolves.toBe('ready');
  expect(next).toHaveBeenCalledOnce();
});

interface FakeSite {
  /** Navigation hops the page makes after the first, such as a redirect. */
  redirects?: string[];
  /** Subresources the page loads. */
  resources?: string[];
  screenshot?: string;
  hang?: boolean;
  /** Requests a board page makes while its HTML loads. */
  contentRequests?: string[];
}

function fakeBinding(site: FakeSite = {}) {
  const requests: { url: string; outcome: 'continue' | 'abort' }[] = [];
  const pages: RenderPage[] = [];
  const viewports: { width: number; height: number }[] = [];
  const scripts: boolean[] = [];
  const schemes: string[] = [];
  const contents: string[] = [];
  let connected = true;
  const newPage = vi.fn(async (): Promise<RenderPage> => {
    let handler: ((request: RenderRequest) => void) | undefined;
    let current = 'about:blank';
    const request = (url: string, navigation: boolean) =>
      new Promise<boolean>((resolve) => {
        handler!({
          url: () => url,
          isNavigationRequest: () => navigation,
          continue: async () => {
            requests.push({ url, outcome: 'continue' });
            resolve(true);
          },
          abort: async () => {
            requests.push({ url, outcome: 'abort' });
            resolve(false);
          },
        });
      });
    const page: RenderPage = {
      setRequestInterception: async () => {},
      on: (_event, next) => {
        handler = next;
      },
      setViewport: async (viewport) => {
        viewports.push(viewport);
      },
      setJavaScriptEnabled: async (enabled) => {
        scripts.push(enabled);
      },
      emulateMediaFeatures: async (features) => {
        schemes.push(features[0]!.value);
      },
      setContent: async (html) => {
        contents.push(html);
        if (site.hang) await new Promise(() => {});
        for (const target of site.contentRequests ?? []) await request(target, false);
      },
      goto: async (url) => {
        if (site.hang) await new Promise(() => {});
        for (const hop of [url, ...(site.redirects ?? [])]) {
          if (!(await request(hop, true))) throw new Error('net::ERR_BLOCKED_BY_CLIENT');
          current = hop;
        }
        for (const resource of site.resources ?? []) await request(resource, false);
        return { status: () => 200 };
      },
      url: () => current,
      title: async () => 'Example',
      content: async () => '<a href="https://example.com/next">Next</a>',
      evaluate: async (expression) =>
        expression.includes('document.links')
          ? [{ text: 'Next', href: 'https://example.com/next' }]
          : expression.includes('scrollHeight')
            ? 9000
            : 'Hello from the page',
      screenshot: async () => site.screenshot ?? 'iVBORw0KGgo=',
      close: vi.fn(async () => {}),
    };
    pages.push(page);
    return page;
  });
  const browser: RenderBrowser = {
    get connected() {
      return connected;
    },
    newPage,
  };
  const launch = vi.fn<BrowserLauncher>(async () => browser);
  return {
    launch,
    requests,
    pages,
    viewports,
    scripts,
    schemes,
    contents,
    newPage,
    disconnect: () => {
      connected = false;
    },
  };
}

function quota(limit = 600, used = 0) {
  const state = { used };
  const charge = vi.fn<BrowserQuota>(async (seconds) => {
    state.used += seconds;
    return { used: state.used, limit };
  });
  return { charge, state };
}

function browser(site?: FakeSite, options: { used?: number; timeoutMs?: number; captureTimeoutMs?: number } = {}) {
  const binding = fakeBinding(site);
  const usage = quota(600, options.used);
  const service = createCloudBrowser({
    binding: {} as Fetcher,
    blockedHosts: ['po.example.org', 'example.org'],
    quota: usage.charge,
    launch: binding.launch,
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.captureTimeoutMs ? { captureTimeoutMs: options.captureTimeoutMs } : {}),
  });
  return { service, binding, usage };
}

describe('cloud browser', () => {
  it('renders text, a snapshot and a screenshot in one browser and charges each call', async () => {
    const { service, binding, usage } = browser();
    await expect(service.fetchPage('https://example.com/')).resolves.toEqual({
      url: 'https://example.com/',
      status: 200,
      title: 'Example',
      text: 'Hello from the page',
      truncated: false,
    });
    await expect(service.snapshot('https://example.com/')).resolves.toMatchObject({
      html: expect.stringContaining('Next'),
      links: [{ text: 'Next', href: 'https://example.com/next' }],
    });
    await expect(service.screenshot({ url: 'https://example.com/', fullPage: true })).resolves.toMatchObject({
      data: 'iVBORw0KGgo=',
      mimeType: 'image/png',
    });
    expect(binding.launch).toHaveBeenCalledOnce();
    expect(binding.pages.every((page) => vi.mocked(page.close).mock.calls.length === 1)).toBe(true);
    // A read before and a charge of at least one second after every call.
    expect(usage.charge.mock.calls.map(([seconds]) => seconds > 0)).toEqual([false, true, false, true, false, true]);
  });

  it('relaunches after Cloudflare closes the idle browser, still one at a time', async () => {
    const { service, binding } = browser();
    await service.fetchPage('https://example.com/');
    binding.disconnect();
    await service.fetchPage('https://example.com/');
    expect(binding.launch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['ftp://example.com/', /must use/u],
    ['file:///etc/passwd', /must use/u],
    ['https://127.0.0.1/', /IP address/u],
    ['http://[::1]/', /IP address/u],
    ['http://localhost:8787/', /fully qualified|private/u],
    ['https://app.localhost/', /private or reserved/u],
    ['http://metadata.google.internal/', /metadata/u],
    ['https://po.example.org/api', /own zone/u],
    ['https://user:pass@example.com/', /credentials/u],
  ])('refuses %s before launching a browser or touching the quota', async (url, reason) => {
    const { service, binding, usage } = browser();
    await expect(service.fetchPage(url)).rejects.toThrow(reason);
    expect(binding.launch).not.toHaveBeenCalled();
    expect(usage.charge).not.toHaveBeenCalled();
  });

  it('refuses a redirect into a refused host and blocks refused subresources', async () => {
    const redirected = browser({ redirects: ['http://169.254.169.254/latest/meta-data/'] });
    await expect(redirected.service.fetchPage('https://example.com/')).rejects.toThrow(/IP address/u);
    expect(redirected.binding.requests.at(-1)).toEqual({
      url: 'http://169.254.169.254/latest/meta-data/',
      outcome: 'abort',
    });
    const loaded = browser({ resources: ['https://metadata.google.internal/x.js', 'data:image/png;base64,AA=='] });
    await expect(loaded.service.fetchPage('https://example.com/')).resolves.toMatchObject({ title: 'Example' });
    expect(loaded.binding.requests.slice(1)).toEqual([
      { url: 'https://metadata.google.internal/x.js', outcome: 'abort' },
      { url: 'data:image/png;base64,AA==', outcome: 'continue' },
    ]);
  });

  it('returns a clear error once the org used its daily seconds', async () => {
    const { service, binding } = browser(undefined, { used: 600 });
    await expect(service.fetchPage('https://example.com/')).rejects.toThrow(
      "This account's daily browser allowance is used up (600 of 600 seconds). All its sessions share it, and it resets at 00:00 UTC.",
    );
    expect(binding.launch).not.toHaveBeenCalled();
  });

  it('ends a page at the hard timeout, closes it, and still charges the time', async () => {
    const { service, binding, usage } = browser({ hang: true }, { timeoutMs: 50 });
    await expect(service.fetchPage('https://example.com/')).rejects.toThrow(/did not finish within 0.05 seconds/u);
    await vi.waitFor(() => expect(binding.pages[0]?.close).toHaveBeenCalled());
    expect(usage.charge).toHaveBeenLastCalledWith(1);
  });

  it('refuses a screenshot over the byte cap', async () => {
    const { service } = browser({ screenshot: 'A'.repeat(Math.ceil((MAX_SCREENSHOT_BYTES * 4) / 3) + 8) });
    await expect(service.screenshot({ url: 'https://example.com/' })).rejects.toThrow(/over the 2097152-byte cap/u);
  });

  it('captures board HTML offline at its size and scheme, charged like any page', async () => {
    const { service, binding, usage } = browser({
      contentRequests: ['https://example.com/tracker.png', 'data:image/png;base64,AA=='],
    });
    await expect(
      service.captureHtml({ html: '<div id="root">Board</div>', width: 640, height: 480, darkMode: true }),
    ).resolves.toEqual({ png: 'iVBORw0KGgo=' });
    expect(binding.contents).toEqual(['<div id="root">Board</div>']);
    expect(binding.viewports).toEqual([{ width: 640, height: 480 }]);
    expect(binding.scripts).toEqual([false]);
    expect(binding.schemes).toEqual(['dark']);
    // No host is reached: only inline data loads.
    expect(binding.requests).toEqual([
      { url: 'https://example.com/tracker.png', outcome: 'abort' },
      { url: 'data:image/png;base64,AA==', outcome: 'continue' },
    ]);
    expect(vi.mocked(binding.pages[0]!.close)).toHaveBeenCalledOnce();
    expect(usage.charge.mock.calls.map(([seconds]) => seconds > 0)).toEqual([false, true]);
  });

  it('refuses a board capture over the allowance, past its deadline, or over the byte cap', async () => {
    const page = { html: '<p></p>', width: 10, height: 10, darkMode: false };
    await expect(browser(undefined, { used: 600 }).service.captureHtml(page)).rejects.toThrow(/allowance is used up/u);
    const hung = browser({ hang: true }, { captureTimeoutMs: 50 });
    await expect(hung.service.captureHtml(page)).rejects.toThrow(/did not render within 0.05 seconds/u);
    await vi.waitFor(() => expect(hung.binding.pages[0]?.close).toHaveBeenCalled());
    const huge = browser({ screenshot: 'A'.repeat(Math.ceil((MAX_CAPTURE_BYTES * 4) / 3) + 8) });
    await expect(huge.service.captureHtml(page)).rejects.toThrow(/over the 16777216-byte cap/u);
  });

  it('is absent unless PO_CLOUD_WEB is on and the binding exists, in signed-in and owner mode alike', () => {
    const env = {
      PO_CLOUD_WEB: 'on',
      BROWSER: {} as Fetcher,
      PO_IDENTITY_ISSUER: 'https://po.example.org',
      PO_NETWORKS: {} as PoWorkerEnv['PO_NETWORKS'],
      PO_OWNER: {} as PoWorkerEnv['PO_OWNER'],
    };
    const tenant = { org: 'org', workspaceId: 'ws' };
    expect(cloudBrowser({ ...env, PO_CLOUD_WEB: undefined }, tenant, 's')).toBeUndefined();
    expect(cloudBrowser({ ...env, PO_CLOUD_WEB: 'yes' }, tenant, 's')).toBeUndefined();
    expect(cloudBrowser({ ...env, BROWSER: undefined }, tenant, 's')).toBeUndefined();
    expect(cloudBrowser(env, undefined, 's')).toMatchObject({ abiVersion: 1 });
    expect(cloudBrowser(env, tenant, 's')).toMatchObject({ abiVersion: 1 });
  });
});
