import { registerLocaleCatalog, setLocale, bindSessionApiWorkspace } from '@agimon-ai/po-core/web';
import { beforeEach as beforeEachApiRoutes } from 'vitest';
beforeEachApiRoutes(() => bindSessionApiWorkspace(() => 'test-workspace'));
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  active: vi.fn(() => true),
  fetch: vi.fn(),
}));

vi.mock('@agimon-ai/po-web-security/browser', () => ({
  browserTransport: { active: mocks.active, fetch: mocks.fetch },
}));

import { activateVerifiedPluginComposition } from '../../src/pwa/workerClient';

const composition = {
  id: 'a'.repeat(64),
  revision: 1,
  manifestUrl: `/api/web-plugins/${'a'.repeat(64)}/1/manifest`,
  rawAssetBaseUrl: `/api/web-plugins/${'a'.repeat(64)}/1/assets`,
  verifiedAssetBaseUrl: `/verified-plugins/${'a'.repeat(64)}/1`,
  pluginEntries: [['alpha', '/entry.js'] as [string, string]],
  assetPaths: ['/entry.js'],
  stylePaths: [],
  channels: [],
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  mocks.fetch.mockReset();
});

describe('the trusted worker client', () => {
  it('localizes known trust errors on the page without changing worker codes', async () => {
    const unregister = registerLocaleCatalog('zh-CN', { 'webClient.worker.trustReset': '安装包信任已重置。' });
    const worker = {
      postMessage: (_message: unknown, ports: MessagePort[]) => {
        ports[0]!.postMessage({ ok: false, code: 'trust-reset', message: 'Bundle trust was reset.' });
      },
    };
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('navigator', { serviceWorker: { ready: Promise.resolve({ active: worker }) } });
    try {
      for (const [locale, message] of [
        ['en', 'Bundle trust was reset.'],
        ['zh-CN', '安装包信任已重置。'],
        ['en', 'Bundle trust was reset.'],
      ]) {
        setLocale(locale);
        await expect(activateVerifiedPluginComposition(composition)).resolves.toEqual({
          ok: false,
          code: 'trust-reset',
          message,
        });
      }
    } finally {
      setLocale('en');
      unregister();
    }
  });
  it('relays plugin downloads through the shared sealed HTTP transport', async () => {
    mocks.fetch.mockResolvedValue(
      new Response('{"signed":true}', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    const worker = {
      postMessage: vi.fn((message: unknown, ports: MessagePort[]) => {
        expect(message).toMatchObject({ relayThroughClient: true });
        const port = ports[0];
        port.addEventListener('message', (event: MessageEvent<unknown>) => {
          const result = event.data as { type?: string; requestId?: number; status?: number };
          if (result.type === 'po:plugin-fetch-result') {
            expect(result.status).toBe(200);
            port.postMessage({ ok: true, revision: 1 });
          }
        });
        port.start();
        port.postMessage({ type: 'po:plugin-fetch', requestId: 7, path: composition.manifestUrl });
      }),
    };
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('navigator', { serviceWorker: { ready: Promise.resolve({ active: worker }) } });

    await expect(activateVerifiedPluginComposition(composition)).resolves.toEqual({ ok: true, revision: 1 });
    expect(mocks.fetch).toHaveBeenCalledWith(composition.manifestUrl, {
      cache: 'no-store',
      credentials: 'include',
    });
  });

  it('does not relay worker requests outside the plugin publication API', async () => {
    const worker = {
      postMessage: vi.fn((_: unknown, ports: MessagePort[]) => {
        const port = ports[0];
        port.addEventListener('message', (event: MessageEvent<unknown>) => {
          const result = event.data as { type?: string; ok?: boolean };
          if (result.type === 'po:plugin-fetch-result' && result.ok === false) {
            port.postMessage({ ok: false, code: 'manifest-fetch', message: 'refused' });
          }
        });
        port.start();
        port.postMessage({
          type: 'po:plugin-fetch',
          requestId: 8,
          path: '/api/workspaces/test-workspace/sessions',
        });
      }),
    };
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('navigator', { serviceWorker: { ready: Promise.resolve({ active: worker }) } });

    await expect(activateVerifiedPluginComposition(composition)).resolves.toEqual({
      ok: false,
      code: 'manifest-fetch',
      message: 'refused',
    });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('keeps loopback plugin downloads inside the service worker', async () => {
    mocks.active.mockReturnValueOnce(false);
    const worker = {
      postMessage: vi.fn((message: unknown, ports: MessagePort[]) => {
        expect(message).toMatchObject({ relayThroughClient: false, assetPaths: ['/entry.js'] });
        const port = ports[0];
        port.start();
        port.postMessage({ ok: true, revision: 1 });
      }),
    };
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('navigator', { serviceWorker: { ready: Promise.resolve({ active: worker }) } });

    await expect(activateVerifiedPluginComposition(composition)).resolves.toEqual({ ok: true, revision: 1 });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('fails a relayed plugin download when the relay channel dropped, without a direct fallback', async () => {
    mocks.active.mockReturnValueOnce(true).mockReturnValueOnce(false);
    const worker = {
      postMessage: vi.fn((_: unknown, ports: MessagePort[]) => {
        const port = ports[0];
        port.addEventListener('message', (event: MessageEvent<unknown>) => {
          const result = event.data as { type?: string; ok?: boolean };
          if (result.type === 'po:plugin-fetch-result') {
            port.postMessage(
              result.ok === false ? { ok: false, code: 'asset-verification', message: 'refused' } : { ok: true },
            );
          }
        });
        port.start();
        port.postMessage({ type: 'po:plugin-fetch', requestId: 9, path: `${composition.rawAssetBaseUrl}/entry.js` });
      }),
    };
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('navigator', { serviceWorker: { ready: Promise.resolve({ active: worker }) } });

    await expect(activateVerifiedPluginComposition(composition)).resolves.toMatchObject({ ok: false });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it.each([
    '/api/web-plugins/a/../../workspaces',
    '/api/web-plugins/a/%2e%2E/%2e%2e/workspaces',
    '/api/web-plugins/a/..\\..\\workspaces',
  ])('refuses normalized plugin paths outside the publication API (%s)', async (path) => {
    const worker = {
      postMessage: vi.fn((_: unknown, ports: MessagePort[]) => {
        const port = ports[0];
        port.addEventListener('message', (event: MessageEvent<unknown>) => {
          if ((event.data as { ok?: boolean }).ok === false)
            port.postMessage({ ok: false, code: 'x', message: 'refused' });
        });
        port.start();
        port.postMessage({ type: 'po:plugin-fetch', requestId: 10, path });
      }),
    };
    vi.stubGlobal('window', globalThis);
    vi.stubGlobal('navigator', { serviceWorker: { ready: Promise.resolve({ active: worker }) } });

    await expect(activateVerifiedPluginComposition(composition)).resolves.toMatchObject({ ok: false });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
