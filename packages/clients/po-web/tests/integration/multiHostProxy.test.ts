import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';

import {
  accountRelayPartition,
  bindComposerActor,
  composerStore,
  updateComposerState,
  sessionsStore,
  applySessionsSnapshot,
} from '@agimon-ai/po-web-dashboard';
import { browserTransportForHost } from '@agimon-ai/po-web-security/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';

import { serveWeb } from '../../src/adapters/httpServer';
import { createNodeWebServerHost } from '../../src/bin/webServerHost';
import { startRelayRuntime } from '../../src/web/app/relayRuntime';
import { createAccountRelays } from '../../src/web/lib/accountRelay';
import * as client from '../../src/web/lib/clientIdentity';
import { cloudRequest } from '../../src/web/lib/cloudPageStore';

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No TCP address.');
  return `http://127.0.0.1:${address.port}`;
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(inventories?: Record<string, unknown>) {
  const received: Array<{ host: string; path: string; cookie?: string; token?: string; origin?: string }> = [];
  const origins: string[] = [];
  let accountSeenResolve!: () => void;
  const accountSeen = new Promise<void>((resolve) => {
    accountSeenResolve = resolve;
  });
  for (const host of ['a', 'b']) {
    const upstream = createServer((request, response) => {
      received.push({
        host,
        path: request.url!,
        cookie: request.headers.cookie,
        token: request.headers['x-po-token'] as string | undefined,
        origin: request.headers.origin,
      });
      if (request.url?.startsWith('/api/auth/')) {
        response.setHeader('content-type', 'application/json');
        if (request.url === '/api/auth/device/code')
          response.end(
            JSON.stringify({
              device_code: `private-${host}`,
              user_code: 'ABCD1234',
              interval: 1,
              expires_in: 60,
              verification_uri_complete: `${origins[host === 'a' ? 0 : 1]}/api/auth/browser/device?user_code=ABCD1234`,
            }),
          );
        else if (request.url === '/api/auth/device/token') {
          response.setHeader('set-cookie', `better-auth.session_token=account-${host}; Path=/; HttpOnly`);
          response.end(JSON.stringify({ access_token: 'opaque' }));
        } else if (request.url === '/api/auth/bootstrap') {
          response.end(
            JSON.stringify({
              cloud: false,
              session: {
                userId: `user-${host}`,
                email: `${host}@example.com`,
                org: `org-${host}`,
                orgName: 'Lab',
                orgs: [{ org: `org-${host}`, name: 'Lab' }],
              },
            }),
          );
          accountSeenResolve();
        } else if (request.url === '/api/auth/pairing-proof')
          response.end(JSON.stringify({ proof: 'a'.repeat(64), expiresAt: Date.now() + 60_000 }));
        else response.end(JSON.stringify({ success: true }));
        return;
      }
      if (request.url === '/api/web-plugin-inventory' && inventories) {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify(inventories[host]));
        return;
      }
      if (request.url?.startsWith('/bundle-assets/')) {
        response.setHeader('content-type', 'text/javascript');
        response.end('export const bundle = true;');
        return;
      }
      if (request.url?.startsWith('/content/')) {
        response.setHeader('content-type', decodeURIComponent(request.url.slice('/content/'.length)));
        response.setHeader('content-security-policy', 'sandbox allow-scripts allow-same-origin');
        response.setHeader('access-control-allow-origin', '*');
        response.setHeader('access-control-allow-credentials', 'true');
        response.setHeader('x-content-type-options', 'invalid');
        response.setHeader('clear-site-data', '"cookies", "storage"');
        response.end('<script>fetch("/api/hosts")</script>');
        return;
      }
      if (request.url === '/redirect') response.writeHead(302, { location: 'https://other.example/api/private' });
      else if (request.url === '/cookie')
        response.setHeader('set-cookie', [
          `__Host-po_device=${host}; Path=/evil; Domain=evil.example; SameSite=None; Secure; Max-Age=60`,
          'unrelated=secret; Path=/',
        ]);
      response.end(host);
    });
    const upgrades = new WebSocketServer({ server: upstream });
    upgrades.on('connection', (socket, request) => {
      socket.send(
        JSON.stringify({
          host,
          path: request.url,
          cookie: request.headers.cookie,
          token: request.headers['x-po-token'],
          origin: request.headers.origin,
        }),
      );
    });
    origins.push(await listen(upstream));
    cleanup.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  }
  const cookieName = (key: string) =>
    `po_device_${key}_${createHash('sha256')
      .update(origins[key === 'a' ? 0 : 1])
      .digest('hex')
      .slice(0, 16)}`;
  const web = await serveWeb({
    port: 0,
    headlessUrl: origins[0],
    headlessToken: 'local-secret',
    webHost: createNodeWebServerHost(),
  });
  cleanup.push(web.close);
  const manage = (method: string, path = '', body?: unknown, origin = web.url) =>
    fetch(`${web.url}/api/hosts${path}`, {
      method,
      headers: { origin, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const add = (hostKey: string, origin: string) => manage('POST', '', { hostKey, origin, label: hostKey });
  expect((await add('a', origins[0])).status).toBe(201);
  expect((await add('b', origins[1])).status).toBe(201);
  received.length = 0;
  return { web, origins, received, manage, add, cookieName, accountSeen };
}

describe('multi-host presentation proxy', () => {
  it('keeps each account only in the process, sends its cookie only to its issuer and drops it when the host is forgotten', async () => {
    const { web, origins, received, manage, add, accountSeen } = await fixture();
    expect((await manage('POST', '/b/account/sign-in', {}, 'https://evil.example')).status).toBe(403);
    expect((await manage('POST', '/b/account/sign-in', { issuer: 'https://evil.example' })).status).toBe(400);
    const started = await manage('POST', '/b/account/sign-in', {});
    expect(started.status).toBe(202);
    expect(started.headers.getSetCookie()).toEqual([]);
    expect(await started.json()).toEqual({
      code: 'ABCD-1234',
      url: `${origins[1]}/api/auth/browser/device?user_code=ABCD1234`,
      expiresAt: expect.any(Number),
    });
    await accountSeen;
    await vi.waitFor(async () =>
      expect(await (await manage('GET', '/b/account')).json()).toMatchObject({
        account: { signedIn: true, cloud: false, org: 'org-b' },
      }),
    );
    const state = await manage('GET', '/b/account');
    expect(state.headers.get('cache-control')).toBe('no-store');
    expect(await state.text()).not.toContain('account-b');
    expect(await (await manage('GET', '/a/account')).json()).toEqual({
      account: { signedIn: false, issuer: origins[0], verified: true, verification: 'signed_out', offline: false },
    });
    const proof = await manage('POST', '/b/account/pairing-proof', {
      requestId: 'pending',
      hostPublicKey: 'h'.repeat(91),
    });
    expect(proof.status).toBe(200);
    expect(await proof.json()).toMatchObject({ proof: 'a'.repeat(64) });
    expect(received.at(-1)).toMatchObject({
      host: 'b',
      path: '/api/auth/pairing-proof',
      cookie: 'better-auth.session_token=account-b',
      origin: 'po://',
      token: undefined,
    });
    await fetch(`${web.url}/hosts/b/api/example`);
    expect(received.at(-1)).toMatchObject({ cookie: undefined });
    expect(
      received
        .filter((call) => call.cookie === 'better-auth.session_token=account-b')
        .every((call) => call.host === 'b' && call.path.startsWith('/api/auth/')),
    ).toBe(true);
    expect((await manage('DELETE', '/b')).status).toBe(200);
    expect((await add('b', origins[0])).status).toBe(201);
    expect(await (await manage('GET', '/b/account')).json()).toEqual({
      account: { signedIn: false, issuer: origins[0], verified: true, verification: 'signed_out', offline: false },
    });
  });

  it.each([
    'text/html',
    'application/javascript',
    'text/javascript',
    'image/svg+xml',
    'text/xml',
    'application/xml',
    'application/xhtml+xml',
  ])('refuses active %s content with locally owned isolation headers', async (type) => {
    const { web } = await fixture();
    const response = await fetch(`${web.url}/hosts/b/content/${encodeURIComponent(type)}`);
    expect(response.status).toBe(415);
    expect(response.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'");
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.has('access-control-allow-origin')).toBe(false);
    expect(await response.text()).not.toContain('<script>');
  });

  it.each(['application/json', 'text/event-stream', 'application/octet-stream', 'image/png', 'video/mp4'])(
    'preserves %s data with isolation headers and no upstream CORS',
    async (type) => {
      const { web } = await fixture();
      const response = await fetch(`${web.url}/hosts/b/content/${encodeURIComponent(type)}`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe(type);
      expect(response.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'");
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.has('access-control-allow-origin')).toBe(false);
      expect(response.headers.has('access-control-allow-credentials')).toBe(false);
      expect(response.headers.has('clear-site-data')).toBe(false);
      await response.text();
    },
  );
  it('serves the local headless bundle assets without remote-host isolation', async () => {
    const { web } = await fixture();
    const response = await fetch(`${web.url}/bundle-assets/dist.js`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/javascript');
    expect(response.headers.has('content-security-policy')).toBe(false);
    expect(await response.text()).toBe('export const bundle = true;');
  });
  it('routes exact paths and queries only to the selected host and keeps unprefixed routing', async () => {
    const { web, received, manage } = await fixture();
    expect(await (await fetch(`${web.url}/hosts/b/api/example?q=1`)).text()).toBe('b');
    expect(received.at(-1)).toMatchObject({ host: 'b', path: '/api/example?q=1', token: undefined });
    for (const path of [
      '/api/plugins/space/sessions/s1/content?space=team&path=a%20b.md',
      '/api/workspaces/w/sessions/s1/attachments?path=%2Ftmp%2Fa.png',
    ]) {
      expect(await (await fetch(`${web.url}/hosts/b${path}`)).text()).toBe('b');
      expect(received.at(-1)).toMatchObject({ host: 'b', path, token: undefined });
    }
    expect((await fetch(`${web.url}/hosts/unknown/api/example`)).status).toBe(404);
    await fetch(`${web.url}/api/example`);
    expect(received.at(-1)).toMatchObject({ host: 'a', token: 'local-secret' });
    expect((await manage('DELETE', '/b')).status).toBe(200);
    expect((await fetch(`${web.url}/hosts/b/api/example`)).status).toBe(404);
    expect(await (await fetch(`${web.url}/hosts/a/api/example`)).text()).toBe('a');
  });

  it('rewrites only the owning device cookie and never leaks local credentials', async () => {
    const { web, received, cookieName } = await fixture();
    const cookies = (await fetch(`${web.url}/hosts/b/cookie`)).headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toContain(`${cookieName('b')}=b; Path=/;`);
    expect(cookies[0]).toContain('HttpOnly; SameSite=Strict');
    expect(cookies[0]).not.toMatch(/Domain=|SameSite=None|Path=\/evil|; Secure/iu);
    expect(cookies[0]).toContain('Max-Age=60');
    const headers = {
      cookie: `__Host-po_device=local; ${cookieName('a')}=A; ${cookieName('b')}=B; other=secret`,
      'x-po-token': 'forged',
      authorization: 'Bearer forged',
    };
    await fetch(`${web.url}/hosts/b/api/example`, { headers });
    expect(received.at(-1)).toMatchObject({ host: 'b', cookie: '__Host-po_device=B', token: undefined });
    await fetch(`${web.url}/hosts/a/api/example`, { headers });
    expect(received.at(-1)?.cookie).toBe('__Host-po_device=A');
    await fetch(`${web.url}/api/example`, { headers });
    expect(received.at(-1)?.cookie).not.toContain('po_device_');
  });

  it('refuses foreign origins, quick tunnels, duplicate keys and redirect origin changes', async () => {
    const { web, manage, add, origins } = await fixture();
    expect((await manage('DELETE', '/a', undefined, 'https://evil.example')).status).toBe(403);
    // Same-origin browser GETs omit Origin, but foreign Origin and mutations cannot.
    expect((await fetch(`${web.url}/api/hosts`)).status).toBe(200);
    expect((await fetch(`${web.url}/api/hosts`, { method: 'POST' })).status).toBe(403);
    expect((await add('quick', 'https://demo.trycloudflare.com')).status).toBe(400);
    expect((await add('quick', 'https://demo.trycloudflare.com.')).status).toBe(400);
    expect((await add('unsafe', 'http://remote.example')).status).toBe(400);
    expect((await add('userinfo', 'https://user:password@example.com')).status).toBe(400);
    expect((await add('a', origins[1])).status).toBe(409);
    expect((await fetch(`${web.url}/hosts/a/redirect`)).status).toBe(502);
    expect((await fetch(`${web.url}/hosts/a/api/remote/frontend`)).status).toBe(403);
  });

  it('does not reuse a forgotten origin credential when a host key is rebound', async () => {
    const { web, received, manage, add, origins, cookieName } = await fixture();
    const oldCookie = `${cookieName('b')}=old-device`;
    await manage('DELETE', '/b');
    expect((await add('b', origins[0])).status).toBe(201);
    await fetch(`${web.url}/hosts/b/api/example`, { headers: { cookie: oldCookie } });
    expect(received.at(-1)).toMatchObject({ host: 'a', cookie: undefined });
  });

  it('admits proxy writes only from the local presentation origin, then names the selected upstream origin', async () => {
    const { web, origins, received, cookieName } = await fixture();
    const path = `${web.url}/hosts/b/api/remote/pair`;
    const headers = { 'content-type': 'application/json', cookie: `${cookieName('b')}=B; account=local-secret` };
    for (const origin of [undefined, 'https://evil.example', origins[1], 'null']) {
      expect(
        (await fetch(path, { method: 'POST', headers: { ...headers, ...(origin ? { origin } : {}) }, body: '{}' }))
          .status,
      ).toBe(403);
    }
    expect(received).toEqual([]);
    const response = await fetch(path, { method: 'POST', headers: { ...headers, origin: web.url }, body: '{}' });
    expect(response.status).toBe(200);
    expect(received.at(-1)).toMatchObject({
      host: 'b',
      path: '/api/remote/pair',
      origin: origins[1],
      cookie: '__Host-po_device=B',
      token: undefined,
    });
    expect(
      (await fetch(`${web.url}/hosts/b/api/example`, { headers: { origin: 'https://evil.example' } })).status,
    ).toBe(403);
    // The proxy still cannot run the host's pairing HTML under the laptop origin.
    expect((await fetch(`${web.url}/hosts/b/content/text%2Fhtml`)).status).toBe(415);
  });

  it.each([undefined, 'https://evil.example', 'null'])(
    'refuses a known-host WebSocket from %s before upgrading',
    async (origin) => {
      const { web, received } = await fixture();
      const status = await new Promise<number>((resolve, reject) => {
        const socket = new WebSocket(`${web.url.replace('http:', 'ws:')}/hosts/a/api/ws`, {
          headers: origin ? { origin } : {},
        });
        socket.on('unexpected-response', (_request, response) => {
          response.resume();
          socket.terminate();
          resolve(response.statusCode!);
        });
        socket.on('error', reject);
        socket.on('open', () => {
          socket.terminate();
          reject(new Error('Unexpected upgrade.'));
        });
      });
      expect(status).toBe(403);
      expect(received).toEqual([]);
    },
  );

  it('routes WebSocket upgrades and cookies, and removal closes only the owning socket', async () => {
    const { web, manage, cookieName, origins } = await fixture();
    const connect = async (key: string) => {
      const socket = new WebSocket(web.url.replace('http:', 'ws:') + `/hosts/${key}/api/ws?value=1`, {
        headers: { origin: web.url, cookie: `${cookieName('a')}=A; ${cookieName('b')}=B; __Host-po_device=local` },
      });
      const message = await new Promise<string>((resolve, reject) => {
        socket.once('message', (data) => {
          if (!Buffer.isBuffer(data)) {
            reject(new Error('Expected a buffered WebSocket frame.'));
            return;
          }
          resolve(data.toString('utf8'));
        });
        socket.once('error', reject);
      });
      return { socket, message: JSON.parse(message) };
    };
    const a = await connect('a');
    const b = await connect('b');
    expect(a.message).toEqual({ host: 'a', path: '/api/ws?value=1', cookie: '__Host-po_device=A', origin: origins[0] });
    expect(b.message).toEqual({ host: 'b', path: '/api/ws?value=1', cookie: '__Host-po_device=B', origin: origins[1] });
    const closed = new Promise<void>((resolve) => b.socket.once('close', () => resolve()));
    await manage('DELETE', '/b');
    await closed;
    expect(a.socket.readyState).toBe(WebSocket.OPEN);
    a.socket.terminate();
  });

  it('returns HTTP 404 for an unknown WebSocket host before upgrading', async () => {
    const { web } = await fixture();
    const status = await new Promise<number>((resolve, reject) => {
      const socket = new WebSocket(web.url.replace('http:', 'ws:') + '/hosts/missing/api/socket');
      socket.on('unexpected-response', (_request, response) => {
        response.resume();
        socket.terminate();
        resolve(response.statusCode!);
      });
      // terminate() after a 404 also emits an error; the promise has already settled, so only a
      // failure before any response rejects.
      socket.on('error', reject);
      socket.on('open', () => {
        socket.terminate();
        reject(new Error('Unexpected upgrade.'));
      });
    });
    expect(status).toBe(404);
  });
});

const CLOUD_KEY = 'launch-key';

async function cloudFixture(cloudKey: string | null = CLOUD_KEY, accountRelay = false, echo = true) {
  const received: Array<Record<string, string | undefined>> = [];
  const upstream = createServer((request, response) => {
    received.push({
      path: request.url,
      cookie: request.headers.cookie,
      org: request.headers['x-po-org'] as string | undefined,
      origin: request.headers.origin,
      token: request.headers['x-po-token'] as string | undefined,
      authorization: request.headers.authorization,
      key: request.headers['x-po-cloud-key'] as string | undefined,
      ...(request.headers['x-po-relay-subject']
        ? {
            subject: String(request.headers['x-po-relay-subject']),
            generation: String(request.headers['x-po-relay-generation']),
            epoch: String(request.headers['x-po-relay-epoch']),
            version: String(request.headers['x-po-relay-version']),
          }
        : {}),
    });
    if (accountRelay) {
      const json = (body: unknown) => {
        response.end(JSON.stringify(body));
      };
      if (request.url === '/api/auth/bootstrap')
        return json({ version: 1, kind: 'hosted', issuer: origin, session: { userId: 'member', org: 'team' } });
      if (request.url === '/api/owner/relay-computers')
        return json({
          computers: [
            {
              hostId: 'relay-' + 'a'.repeat(43),
              generation: 3,
              grantEpoch: '7',
              protocolVersion: 1,
              state: 'online',
              online: true,
            },
          ],
        });
      if (request.url?.startsWith('/hosts/relay-')) {
        response.statusCode = terminal ? 410 : 200;
        return json({ workspaces: [] });
      }
    }
    response.setHeader('set-cookie', ['__Host-po_device=cloud; Path=/; Secure', 'better-auth.session=x; Path=/']);
    response.end('cloud');
  });
  const upgrades = new WebSocketServer({ server: upstream });
  upgrades.on('connection', (socket, request) => {
    if (!echo) return;
    socket.send(
      JSON.stringify({
        path: request.url,
        cookie: request.headers.cookie,
        org: request.headers['x-po-org'],
        origin: request.headers.origin,
        key: request.headers['x-po-cloud-key'],
      }),
    );
  });
  const origin = await listen(upstream);
  cleanup.push(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
  const other = createServer((request, response) => {
    received.push({ path: `other${request.url}`, cookie: request.headers.cookie, origin: request.headers.origin });
    response.end('other');
  });
  const otherOrigin = await listen(other);
  cleanup.push(() => new Promise<void>((resolve) => other.close(() => resolve())));
  const web = await serveWeb({
    port: 0,
    headlessUrl: otherOrigin,
    headlessToken: 'local-secret',
    cloudKey: cloudKey ?? undefined,
    accountRelay,
    webHost: createNodeWebServerHost(),
  });
  cleanup.push(web.close);
  const manage = (method: string, path = '', body?: unknown, key: string | null = CLOUD_KEY) =>
    fetch(`${web.url}/api/hosts${path}`, {
      method,
      headers: {
        origin: web.url,
        'content-type': 'application/json',
        ...(key === null ? {} : { 'x-po-cloud-key': key }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  let terminal = false;
  return {
    web,
    origin,
    otherOrigin,
    received,
    manage,
    upgrades,
    revoke: () => {
      terminal = true;
    },
  };
}

async function cloudSocket(
  url: string,
  key: string | undefined,
  origin = 'http://127.0.0.1',
): Promise<{ socket?: WebSocket; status?: number; message?: unknown }> {
  const socket = new WebSocket(url, {
    headers: {
      origin,
      cookie: 'forged=1',
      ...(key === undefined ? {} : { 'x-po-cloud-key': key }),
    },
  });
  return await new Promise((resolve, reject) => {
    socket.on('unexpected-response', (_request, response) => {
      response.resume();
      socket.terminate();
      resolve({ status: response.statusCode });
    });
    socket.once('message', (data) => {
      if (!Buffer.isBuffer(data)) {
        reject(new Error('Expected a buffered WebSocket frame.'));
        return;
      }
      resolve({ socket, message: JSON.parse(data.toString('utf8')) });
    });
    socket.once('error', reject);
  });
}

describe('Po Cloud credential slot', () => {
  it('sends the stored credential, org and app origin to the cloud gateway path, without caller credentials', async () => {
    const { web, origin, received, manage } = await cloudFixture();
    expect((await manage('POST', '', { hostKey: 'cloud', origin, label: 'Po Cloud' })).status).toBe(201);
    expect(
      (await fetch(`${web.url}/hosts/cloud/api/example`, { headers: { 'x-po-cloud-key': CLOUD_KEY } })).status,
    ).toBe(401);
    expect(
      (await manage('PUT', '/cloud/credential', { cookie: 'better-auth.session_token=abc', org: 'org-1' })).status,
    ).toBe(200);
    for (const org of [undefined, 'other']) {
      const headers = { 'x-po-cloud-key': CLOUD_KEY, ...(org && { 'x-po-org': org }) };
      expect((await fetch(`${web.url}/hosts/cloud/api/example`, { headers })).status).toBe(403);
    }
    const conflict = await fetch(`${web.url}/hosts/cloud/api/orgs/other/workspaces`, {
      headers: { 'x-po-cloud-key': CLOUD_KEY, 'x-po-org': 'org-1' },
    });
    expect(conflict.status).toBe(403);
    expect(received.some(({ path }) => path === '/hosts/cloud/api/example')).toBe(false);
    const response = await fetch(`${web.url}/hosts/cloud/api/example?q=1`, {
      headers: {
        'x-po-cloud-key': CLOUD_KEY,
        origin: web.url,
        cookie: 'forged=1',
        authorization: 'Bearer forged',
        'x-po-token': 'forged',
        'x-po-org': 'org-1',
      },
    });
    expect(await response.text()).toBe('cloud');
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(received.at(-1)).toEqual({
      path: '/hosts/cloud/api/example?q=1',
      cookie: 'better-auth.session_token=abc',
      org: 'org-1',
      origin: 'po://',
      token: undefined,
      authorization: undefined,
      key: undefined,
    });
  });

  it('refuses the cloud host and credential route without the launch key', async () => {
    const { web, origin, manage } = await cloudFixture();
    expect((await manage('POST', '', { hostKey: 'cloud', origin, label: 'Po Cloud' }, null)).status).toBe(403);
    expect((await manage('POST', '', { hostKey: 'cloud', origin, label: 'Po Cloud' }, 'wrong')).status).toBe(403);
    expect((await manage('POST', '', { hostKey: 'cloud', origin, label: 'Po Cloud' })).status).toBe(201);
    expect((await manage('PUT', '/cloud/credential', { cookie: 'c', org: 'o' }, null)).status).toBe(403);
    expect((await manage('PUT', '/cloud/credential', { cookie: 'c', org: 'o' }, 'wrong')).status).toBe(403);
    expect((await manage('DELETE', '/cloud/credential', undefined, null)).status).toBe(403);
    expect((await manage('DELETE', '/cloud', undefined, null)).status).toBe(403);
    expect((await manage('PUT', '/cloud/credential', { cookie: 'c\r\nx: y', org: 'o' })).status).toBe(400);
    expect((await manage('PUT', '/cloud/credential', { cookie: 'c', org: 'o' })).status).toBe(200);
    expect((await fetch(`${web.url}/hosts/cloud/api/example`)).status).toBe(403);
    expect((await fetch(`${web.url}/hosts/cloud/api/example`, { headers: { 'x-po-cloud-key': 'wrong' } })).status).toBe(
      403,
    );
    const ws = `${web.url.replace('http:', 'ws:')}/hosts/cloud/api/ws`;
    expect((await cloudSocket(ws, undefined)).status).toBe(403);
    // The credential route also keeps the local-origin guard.
    expect(
      (
        await fetch(`${web.url}/api/hosts/cloud/credential`, {
          method: 'DELETE',
          headers: { origin: 'https://evil.example', 'x-po-cloud-key': CLOUD_KEY },
        })
      ).status,
    ).toBe(403);
  });

  it('disables the cloud host entirely when no launch key is configured', async () => {
    const { web, origin, manage } = await cloudFixture(null);
    expect((await manage('POST', '', { hostKey: 'cloud', origin, label: 'Po Cloud' })).status).toBe(403);
    expect((await manage('PUT', '/cloud/credential', { cookie: 'c', org: 'o' })).status).toBe(403);
    expect(
      (await fetch(`${web.url}/hosts/cloud/api/example`, { headers: { 'x-po-cloud-key': CLOUD_KEY } })).status,
    ).toBe(403);
  });

  it('relays the credential on WebSockets and closes cloud sockets when the credential is removed', async () => {
    const { web, origin, otherOrigin, manage } = await cloudFixture();
    expect((await manage('POST', '', { hostKey: 'cloud', origin, label: 'Po Cloud' })).status).toBe(201);
    expect((await manage('POST', '', { hostKey: 'other', origin: otherOrigin, label: 'Other' })).status).toBe(201);
    expect((await manage('PUT', '/cloud/credential', { cookie: 'session=abc', org: 'org-1' })).status).toBe(200);
    const ws = `${web.url.replace('http:', 'ws:')}/hosts/cloud/api/orgs/org-1/ws?value=1`;
    expect((await cloudSocket(ws.replace('org-1', 'other'), CLOUD_KEY)).status).toBe(403);
    expect((await cloudSocket(ws.replace('orgs/org-1/', ''), CLOUD_KEY)).status).toBe(403);
    const session = await cloudSocket(ws.replace('/ws?', '/workspaces/w/sessions/s/ws?'), CLOUD_KEY);
    expect(session.message).toMatchObject({
      path: '/hosts/cloud/api/orgs/org-1/workspaces/w/sessions/s/ws?value=1',
      org: 'org-1',
    });
    session.socket!.close();
    const opened = await cloudSocket(ws, CLOUD_KEY);
    expect(opened.message).toEqual({
      path: '/hosts/cloud/api/orgs/org-1/ws?value=1',
      cookie: 'session=abc',
      org: 'org-1',
    });
    const closed = new Promise<void>((resolve) => opened.socket!.once('close', () => resolve()));
    expect((await manage('DELETE', '/cloud/credential')).status).toBe(200);
    await closed;
    expect((await cloudSocket(ws, CLOUD_KEY)).status).toBe(401);
    expect(
      (await fetch(`${web.url}/hosts/cloud/api/example`, { headers: { 'x-po-cloud-key': CLOUD_KEY } })).status,
    ).toBe(401);
  });

  it('forgets the credential with the cloud host and leaves other hosts unchanged', async () => {
    const { web, origin, otherOrigin, received, manage } = await cloudFixture();
    expect((await manage('POST', '', { hostKey: 'cloud', origin, label: 'Po Cloud' })).status).toBe(201);
    expect((await manage('POST', '', { hostKey: 'other', origin: otherOrigin, label: 'Other' }, null)).status).toBe(
      201,
    );
    expect((await manage('PUT', '/cloud/credential', { cookie: 'session=abc', org: 'org-1' })).status).toBe(200);
    await fetch(`${web.url}/hosts/other/api/example`, { headers: { origin: web.url, cookie: 'forged=1' } });
    expect(received.at(-1)).toEqual({ path: 'other/api/example', cookie: undefined, origin: otherOrigin });
    expect((await manage('DELETE', '/cloud')).status).toBe(200);
    expect((await manage('POST', '', { hostKey: 'cloud', origin: otherOrigin, label: 'Po Cloud' })).status).toBe(201);
    expect(
      (await fetch(`${web.url}/hosts/cloud/api/example`, { headers: { 'x-po-cloud-key': CLOUD_KEY } })).status,
    ).toBe(401);
  });
});

it('selects fingerprints only from the local verified map, never POST fields or remote inventories', async () => {
  const entry = { packageName: 'calendar', pluginId: 'calendar', fingerprint: 'verified' };
  const inventories = {
    a: { networkId: 'network', hostId: 'local', webPlugins: { peer: [entry] } },
    b: { networkId: 'network', hostId: 'peer', webPlugins: { peer: [{ ...entry, fingerprint: 'forged' }] } },
  };
  const { web, manage, origins, received, cookieName } = await fixture(inventories);
  const read = async () =>
    (
      await (
        await fetch(`${web.url}/api/hosts`, {
          headers: { cookie: `${cookieName('b')}=B; __Host-po_device=local` },
        })
      ).json()
    ).hosts.find((host: { hostKey: string }) => host.hostKey === 'b');
  expect((await read()).packages).toEqual([entry]);
  expect((await read()).hostId).toBe('peer');
  expect(received.filter((request) => request.host === 'b').at(-1)).toMatchObject({
    cookie: '__Host-po_device=B',
    token: undefined,
  });
  inventories.b.hostId = 'unknown';
  expect((await read()).packages).toEqual([]);
  expect((await read()).hostId).toBeUndefined();
  inventories.b.hostId = '__proto__';
  expect((await read()).packages).toEqual([]);
  inventories.b.hostId = 'peer';
  inventories.b.networkId = 'different';
  expect((await read()).packages).toEqual([]);
  await manage('DELETE', '/b');
  await manage('POST', '', {
    hostKey: 'b',
    origin: origins[1],
    label: 'b',
    packages: [entry],
    hostId: 'peer',
    networkId: 'network',
  });
  expect((await read()).packages).toEqual([]);
  expect((await read()).hostId).toBeUndefined();
});

it('pins desktop account relay sockets to the presentation origin and credential organization', async () => {
  const { web, origin, manage, received } = await cloudFixture(CLOUD_KEY, true);
  await manage('POST', '', { hostKey: 'cloud', origin, label: 'Po Cloud' });
  await manage('PUT', '/cloud/credential', { cookie: 'session=abc', org: 'team' });
  const path = '/hosts/relay-' + 'a'.repeat(43) + '/api/ws?poClient=meta&poRelay=';
  const pins = (org: string) => Buffer.from(JSON.stringify([1, org, 'member', 3, '7'])).toString('base64url');
  const ws = web.url.replace('http:', 'ws:') + '/hosts/cloud' + path;
  expect((await cloudSocket(ws + pins('team'), CLOUD_KEY)).status).toBe(403);
  expect((await cloudSocket(ws + pins('other'), CLOUD_KEY, web.url)).status).toBe(403);
  const opened = await cloudSocket(ws + pins('team'), CLOUD_KEY, web.url);
  expect(opened.message).toEqual({ origin, cookie: 'session=abc', path: path + pins('team') });
  opened.socket?.close();
  await fetch(web.url + '/hosts/cloud/api/owner/relay-computers', {
    headers: { 'x-po-cloud-key': CLOUD_KEY, 'x-po-org': 'team' },
  });
  expect(received.at(-1)).toMatchObject({ path: '/api/owner/relay-computers', cookie: 'session=abc', org: 'team' });
});

it.each([
  { desktop: false, code: 1011 },
  { desktop: false, code: 1000 },
  { desktop: true, code: 1000 },
  { desktop: true, code: 1011 },
])('probes a closed scoped socket and retires its authority ($desktop, $code)', async ({ desktop, code }) => {
  const { web, origin, manage, received, upgrades, revoke } = await cloudFixture(CLOUD_KEY, true, false);
  await manage('POST', '', { hostKey: 'cloud', origin, label: 'Po Cloud' });
  await manage('PUT', '/cloud/credential', { cookie: 'session=abc', org: 'team' });
  const page = desktop ? web.url : origin;
  const location = new URL(page);
  const headers: Record<string, string> = desktop ? { 'x-po-cloud-key': CLOUD_KEY } : { cookie: 'session=abc' };
  const network = globalThis.fetch;
  vi.stubGlobal('location', location);
  const storage = new Map<string, string>();
  const sessionStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  };
  vi.stubGlobal('window', Object.assign(new EventTarget(), { location, sessionStorage }));
  vi.stubGlobal('fetch', (path: string, init: RequestInit) =>
    network(new URL(path, page), {
      ...init,
      headers: { ...Object.fromEntries(new Headers(init.headers)), ...headers },
    }),
  );
  vi.stubGlobal(
    'WebSocket',
    class extends WebSocket {
      constructor(url: string) {
        super(url, { origin: page, headers });
      }
    },
  );
  vi.spyOn(client, 'currentClientMetadata').mockReturnValue({
    version: 1,
    deviceId: 'cloud-device',
    instanceId: 'cloud-app',
    clientKind: 'web',
    deviceName: 'Browser',
    nameUpdatedAt: 1,
  });
  const relays = createAccountRelays(cloudRequest, desktop, startRelayRuntime);
  const sockets = new Map<string, WebSocket>();
  upgrades.on('connection', (socket, request) => {
    sockets.set(new URL(request.url!, origin).pathname, socket);
  });
  try {
    await relays.refresh({ signedIn: true, issuer: origin, org: 'team', subject: 'member' });
    const [[id, open]] = relays.connections;
    const session = id + '/s';
    const base = '/hosts/relay-' + 'a'.repeat(43) + '/api';
    await vi.waitFor(() => expect(sockets.has(base + '/ws')).toBe(true));
    const http = browserTransportForHost(id);
    expect((await http.fetch('/api/workspaces')).ok).toBe(true);
    applySessionsSnapshot({ sessions: [{ id: session, name: 'Private', workspaceId: id + '/w' }] }, id);
    sessionsStore.setState((state) => ({ ...state, activeId: session }));
    await vi.waitFor(() => expect(sockets.has(base + '/workspaces/w/sessions/s/ws')).toBe(true));
    bindComposerActor(session, 'member');
    updateComposerState(session, (state) => ({ ...state, draft: 'restricted' }));
    expect(composerStore.state[session]?.draft).toBe('restricted');
    const path = base + (desktop ? '/workspaces/w/sessions/s' : '');
    revoke();
    sockets.get(path + '/ws')!.close(code);
    await vi.waitFor(() => expect(accountRelayPartition(id)).toBeNull());
    expect(received.at(-1)).toMatchObject({
      path: desktop ? path : base + '/workspaces',
      org: 'team',
      cookie: 'session=abc',
      subject: 'member',
      generation: '3',
      epoch: '7',
      version: '1',
    });
    expect(sessionsStore.state.byId[session]).toBeUndefined();
    expect(composerStore.state[session]).toBeUndefined();
    bindComposerActor(session, 'member');
    expect(composerStore.state[session]).toBeUndefined();
    expect(() => open('/api/ws')).toThrow();
    await expect(http.fetch('/api/workspaces')).rejects.toThrow();
    await vi.waitFor(() => expect(upgrades.clients.size).toBe(0));
    expect(received.map((entry) => entry.path).filter((path) => path !== 'other/api/remote/frontend')).toEqual([
      '/api/auth/bootstrap',
      '/api/owner/relay-computers',
      base + '/workspaces',
      desktop ? path : base + '/workspaces',
    ]);
  } finally {
    relays.stop();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
