import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { CloudEnrollmentUnavailable } from '@agimon-ai/po-identity/desktopAccount';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serveWeb } from '../../src/adapters/httpServer';
import { createNodeWebServerHost } from '../../src/bin/webServerHost';
import { createBrowserAccount } from '../../src/services/browserAccount';

const servers: { close(): Promise<void> }[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

async function startUpstream() {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  servers.push({
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  });
  return { url: `http://127.0.0.1:${String(port)}`, hits };
}

function mockAccount() {
  const fetchMock = vi.fn(async (input: URL | RequestInfo) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === '/api/auth/device/code') {
      return Response.json({
        device_code: 'dev-code',
        user_code: 'WXYZ5678',
        interval: 60,
        expires_in: 600,
        verification_uri_complete: 'https://cloud.example.test/api/auth/browser/device?user_code=WXYZ5678',
      });
    }
    if (url.pathname === '/api/auth/device/token') {
      return Response.json({ error: 'authorization_pending' }, { status: 400 });
    }
    if (url.pathname === '/api/auth/sign-out') {
      return Response.json({ success: true });
    }
    throw new Error(`Unexpected path: ${url.pathname}`);
  });
  return createBrowserAccount({ issuer: 'https://cloud.example.test', fetch: fetchMock as typeof fetch });
}

describe('po-web three local account broker modes', () => {
  it('opens localhost bookmarks on the registered origin without forwarding account API requests', async () => {
    const upstream = await startUpstream();
    const web = await serveWeb({
      port: 0,
      host: '127.0.0.1',
      headlessUrl: upstream.url,
      localAccountMode: 'standalone-broker',
      localCloudAccount: mockAccount(),
      webHost: createNodeWebServerHost(),
    });
    servers.push(web);
    const alias = web.url.replace('127.0.0.1', 'localhost');
    const path = '/settings/remote?workspace=one%2Ftwo';
    const navigation = { headers: { accept: 'text/html', 'sec-fetch-dest': 'document' }, redirect: 'manual' as const };
    const redirect = await fetch(alias + path, navigation);
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('location')).toBe(web.url + path);
    expect((await fetch(web.url + path, navigation)).status).toBe(200);
    const probe = await fetch(alias, { method: 'HEAD' });
    expect(probe.status).toBe(204);
    expect(probe.headers.get('x-po-presentation-origin')).toBe(web.url);
    expect((await fetch(web.url, { method: 'HEAD' })).headers.has('x-po-presentation-origin')).toBe(false);
    expect((await fetch(alias + path, { redirect: 'manual' })).status).not.toBe(302);
    expect((await fetch(alias + '/api/cloud/account', navigation)).status).toBe(403);
    expect((await fetch(web.url + '/api/cloud/account')).status).toBe(200);
  });

  it('reports only an issuer outage status and keeps authorization refusals opaque', async () => {
    const upstream = await startUpstream();
    const account = mockAccount();
    account.enrollmentRequest = vi
      .fn()
      .mockRejectedValueOnce(new CloudEnrollmentUnavailable({ status: 500 }))
      .mockRejectedValueOnce(new Error('private reason'));
    const web = await serveWeb({
      port: 0,
      host: '127.0.0.1',
      headlessUrl: upstream.url,
      localAccountMode: 'standalone-broker',
      localCloudAccount: account,
      webHost: createNodeWebServerHost(),
    });
    servers.push(web);
    const enroll = () =>
      fetch(web.url + '/api/cloud/account/enrollment', {
        method: 'POST',
        headers: { origin: web.url, 'x-po-csrf': '1', 'content-type': 'application/json' },
        body: JSON.stringify({
          issuer: 'https://cloud.example.test',
          subject: 'user',
          path: '/api/auth/devices/enroll',
          body: {},
        }),
      });
    const outage = await enroll();
    expect(outage.status).toBe(502);
    expect(await outage.json()).toEqual({ error: 'Cloud enrollment unavailable.', upstreamStatus: 500 });
    const refused = await enroll();
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: 'Enrollment refused.' });
  });
  it('Mode 1 (standalone-broker): serves /api/cloud/account with Origin + x-po-csrf guards and non-owner read-only mode', async () => {
    const upstream = await startUpstream();
    const account = mockAccount();
    const web = await serveWeb({
      port: 0,
      host: '127.0.0.1',
      headlessUrl: upstream.url,
      localAccountMode: 'standalone-broker',
      localCloudAccount: account,
      webHost: createNodeWebServerHost(),
    });
    servers.push(web);

    // GET requires no Origin header and returns detached state.
    const getRes = await fetch(`${web.url}/api/cloud/account`);
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toMatchObject({ account: { signedIn: false } });

    for (const headers of [
      { origin: 'https://other.example', 'x-po-csrf': '1' },
      { origin: web.url, 'x-po-csrf': '0' },
      { origin: '', 'x-po-csrf': '1' },
    ]) {
      const denied = await fetch(web.url + '/api/cloud/account/enrollment', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: '{}',
      });
      expect(denied.status).toBe(403);
    }
    // POST without x-po-csrf is refused with 403.
    const noCsrf = await fetch(`${web.url}/api/cloud/account/sign-in`, {
      method: 'POST',
      headers: { origin: web.url, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(noCsrf.status).toBe(403);

    // POST with local Origin + x-po-csrf: 1 starts sign-in.
    const signIn = await fetch(`${web.url}/api/cloud/account/sign-in`, {
      method: 'POST',
      headers: { origin: web.url, 'content-type': 'application/json', 'x-po-csrf': '1' },
      body: '{}',
    });
    expect(signIn.status).toBe(202);
    expect(await signIn.json()).toMatchObject({ code: 'WXYZ-5678' });

    // Cancel clears pending state.
    const cancel = await fetch(`${web.url}/api/cloud/account/cancel`, {
      method: 'POST',
      headers: { origin: web.url, 'content-type': 'application/json', 'x-po-csrf': '1' },
      body: '{}',
    });
    expect(cancel.status).toBe(200);
    expect((await cancel.json()).pending).toBeUndefined();

    // Mode 1 org-library POST without x-po-csrf is refused locally before reaching upstream.
    const orgNoCsrf = await fetch(`${web.url}/api/plugins/marketplace/org-library/enable`, {
      method: 'POST',
      headers: { origin: web.url, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(orgNoCsrf.status).toBe(403);
    expect(upstream.hits.filter((hit) => hit.includes('org-library'))).toEqual([]);

    await account.close();

    // Non-owner Mode 1 stays read-only and returns 409 on mutation.
    const nonOwnerWeb = await serveWeb({
      port: 0,
      host: '127.0.0.1',
      headlessUrl: upstream.url,
      localAccountMode: 'standalone-broker',
      localCloudNonOwner: true,
      webHost: createNodeWebServerHost(),
    });
    servers.push(nonOwnerWeb);
    const nonOwnerGet = await fetch(`${nonOwnerWeb.url}/api/cloud/account`);
    expect(nonOwnerGet.status).toBe(200);
    expect(await nonOwnerGet.json()).toMatchObject({ nonOwner: true, account: { signedIn: false } });
    const nonOwnerPost = await fetch(`${nonOwnerWeb.url}/api/cloud/account/sign-in`, {
      method: 'POST',
      headers: { origin: nonOwnerWeb.url, 'content-type': 'application/json', 'x-po-csrf': '1' },
      body: '{}',
    });
    expect(nonOwnerPost.status).toBe(409);
  });

  it('Mode 2 (desktop-broker): returns 404 on /api/cloud/account and revokes access when Desktop IPC disconnects', async () => {
    const upstream = await startUpstream();
    let authorized = true;
    const web = await serveWeb({
      port: 0,
      host: '127.0.0.1',
      headlessUrl: upstream.url,
      cloudKey: 'desktop-secret',
      localAccountMode: 'desktop-broker',
      isDesktopAuthorized: () => authorized,
      webHost: createNodeWebServerHost(),
    });
    servers.push(web);

    const orgHits = () => upstream.hits.filter((hit) => hit.includes('org-library'));
    expect((await fetch(`${web.url}/api/cloud/account`)).status).toBe(404);
    expect((await fetch(`${web.url}/api/plugins/marketplace/org-library`)).status).toBe(200);
    expect(orgHits()).toHaveLength(1);

    // Revoke Desktop IPC authorization -> org-library is refused locally with 0 new upstream hits.
    authorized = false;
    const revoked = await fetch(`${web.url}/api/plugins/marketplace/org-library`);
    expect(revoked.status).toBe(403);
    expect(orgHits()).toHaveLength(1);
  });

  it('Mode 3 (external-or-remote): returns 404 on /api/cloud/account and refuses org-library with 403 and 0 upstream requests', async () => {
    const upstream = await startUpstream();
    const web = await serveWeb({
      port: 0,
      host: '127.0.0.1',
      headlessUrl: upstream.url,
      localAccountMode: 'external-or-remote',
      webHost: createNodeWebServerHost(),
    });
    servers.push(web);

    expect((await fetch(`${web.url}/api/cloud/account`)).status).toBe(404);
    for (const route of ['/api/plugins/marketplace/org-library', '/api/marketplace/org-library/enable']) {
      const res = await fetch(`${web.url}${route}`, {
        method: route.endsWith('/enable') ? 'POST' : 'GET',
        headers: { origin: web.url, 'content-type': 'application/json', 'x-po-csrf': '1' },
        ...(route.endsWith('/enable') ? { body: '{}' } : {}),
      });
      expect(res.status, route).toBe(403);
    }
    expect(upstream.hits.filter((hit) => hit.includes('org-library'))).toEqual([]);
  });
});
