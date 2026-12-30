import fs from 'node:fs';
import { createServer, request as requestHttp, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';

import { startHeadless } from '../../src/adapters/headlessProcess';
import { serveWeb } from '../../src/adapters/httpServer';
import { createNodeHeadlessProcessHost } from '../../src/bin/headlessProcessHost';
import { createNodeWebServerHost } from '../../src/bin/webServerHost';
import type { WebServer } from '../../src/types/bridge';

const headlessHost = createNodeHeadlessProcessHost();
const webHost = createNodeWebServerHost();

function listen(server: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('The test server did not expose a TCP address.'));
        return;
      }
      resolve(`http://127.0.0.1:${String(address.port)}`);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

function rawGet(origin: string, requestPath: string): Promise<{ body: string; status: number }> {
  const target = new URL(origin);
  return new Promise((resolve, reject) => {
    const request = requestHttp(
      { hostname: target.hostname, method: 'GET', path: requestPath, port: target.port },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({ body: Buffer.concat(chunks).toString('utf8'), status: response.statusCode ?? 0 }),
        );
      },
    );
    request.once('error', reject);
    request.end();
  });
}

describe('the web presentation server', () => {
  let assetsDir: string;
  let upstream: Server;
  let upstreamUrl: string;
  let presentation: WebServer;
  let upstreamSockets: WebSocketServer;
  let registration: { origin: string; token: string | undefined; proof: string | undefined } | undefined;
  let registrationFailures = 0;
  let registrationAttempts = 0;
  let streamStarted: Promise<void>;
  let markStreamStarted: (() => void) | undefined;
  let finishStream: (() => void) | undefined;
  let notices: string[];
  let upstreamStreamClosed: Promise<void>;
  let markUpstreamStreamClosed: (() => void) | undefined;
  let slowStarted: Promise<void>;
  let markSlowStarted: (() => void) | undefined;
  let slowClosed: Promise<void>;
  let markSlowClosed: (() => void) | undefined;
  let redirectTarget: string | undefined;
  beforeEach(async () => {
    assetsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-web-assets-'));
    fs.writeFileSync(path.join(assetsDir, 'index.html'), '<!doctype html><title>cockpit</title>');
    fs.mkdirSync(path.join(assetsDir, 'assets'));
    fs.writeFileSync(path.join(assetsDir, 'assets', 'app.js'), 'globalThis.cockpit = true;');
    registration = undefined;
    redirectTarget = undefined;
    registrationFailures = 0;
    registrationAttempts = 0;
    streamStarted = new Promise<void>((resolve) => {
      markStreamStarted = resolve;
    });
    finishStream = undefined;
    notices = [];
    upstreamStreamClosed = new Promise<void>((resolve) => {
      markUpstreamStreamClosed = resolve;
    });
    slowStarted = new Promise<void>((resolve) => {
      markSlowStarted = resolve;
    });
    slowClosed = new Promise<void>((resolve) => {
      markSlowClosed = resolve;
    });
    upstream = createServer((request, response) => {
      if (request.url === '/api/remote/frontend' && request.method === 'POST') {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          registrationAttempts += 1;
          if (registrationFailures-- > 0) {
            response.writeHead(503);
            response.end();
            return;
          }
          registration = {
            origin: (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { origin: string }).origin,
            token: request.headers['x-po-token'] as string | undefined,
            proof: request.headers['x-po-web-registration'] as string | undefined,
          };
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      if (request.url === '/api/client-devices/test-device') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            token: request.headers['x-po-token'],
            csrf: request.headers['x-po-csrf'],
            origin: request.headers.origin,
          }),
        );
        return;
      }
      if (request.url === '/api/redirect' && redirectTarget) {
        response.writeHead(302, { location: redirectTarget });
        response.end();
        return;
      }
      if (request.url === '/api/stream') {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.write('first\n');
        finishStream = () => {
          if (!response.destroyed) response.end('second\n');
        };
        request.on('close', () => markUpstreamStreamClosed?.());
        markStreamStarted?.();
        return;
      }
      // Never answers: stands in for headless work still running when the page reloads.
      if (request.url === '/api/slow') {
        request.on('close', () => markSlowClosed?.());
        markSlowStarted?.();
        return;
      }
      if (
        request.url === '/.well-known/oauth-authorization-server' ||
        request.url?.startsWith('/.well-known/oauth-protected-resource/') === true ||
        request.url?.startsWith('/oauth/authorize') === true ||
        request.url === '/oauth/token'
      ) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ path: request.url, token: request.headers['x-po-token'] }));
        return;
      }
      if (request.url !== '/api/health') {
        response.writeHead(404);
        response.end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          ok: true,
          token: request.headers['x-po-token'],
          registration: request.headers['x-po-web-registration'],
        }),
      );
    });
    upstreamSockets = new WebSocketServer({ server: upstream });
    upstreamSockets.on('connection', (socket) => {
      socket.on('message', (message) => socket.send(message));
    });
    upstreamUrl = await listen(upstream);
    presentation = await serveWeb({
      port: 0,
      assetsDir,
      headlessUrl: upstreamUrl,
      headlessToken: 'test-token',
      onNotice: (message) => notices.push(message),
      webHost,
    });
  });

  afterEach(async () => {
    finishStream?.();
    await presentation.close();
    upstreamSockets.close();
    await closeServer(upstream);
    fs.rmSync(assetsDir, { recursive: true, force: true });
  });

  it('rejects malformed targets without losing the listener', async () => {
    expect((await rawGet(presentation.url, '//[')).status).toBe(400);
    expect((await fetch(presentation.url + '/api/health')).status).toBe(200);
  });

  it('rejects oversized chunked uploads and restores capacity', async () => {
    await presentation.close();
    presentation = await serveWeb({
      port: 0,
      assetsDir,
      headlessUrl: upstreamUrl,
      httpLimits: { maxBodyBytesTotal: 4, maxBodyRequests: 1 },
      webHost,
    });
    const url = presentation.url + '/oauth/token';
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = requestHttp(url, { method: 'POST' }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.once('error', reject);
      req.write('abcd');
      req.end('e');
    });
    expect(status).toBe(413);
    expect((await fetch(url, { method: 'POST', body: 'abcd' })).status).toBe(200);
  });
  it.each([
    { maxBodyBytesTotal: 4, maxBodyRequests: 2 },
    { maxBodyBytesTotal: 16, maxBodyRequests: 1 },
  ])('holds body capacity until disconnect and then recovers: %o', async (httpLimits) => {
    await presentation.close();
    presentation = await serveWeb({ port: 0, assetsDir, headlessUrl: upstreamUrl, httpLimits, webHost });
    const controller = new AbortController();
    const post = () => fetch(presentation.url + '/oauth/token', { method: 'POST', body: 'x' });
    const pending = fetch(presentation.url + '/api/slow', {
      method: 'POST',
      body: 'abcd',
      signal: controller.signal,
    }).catch(() => undefined);
    try {
      await slowStarted;
      expect((await post()).status).toBe(503);
    } finally {
      controller.abort();
      await pending;
    }
    await slowClosed;
    expect((await post()).status).toBe(200);
  });

  it('times out missing headers but leaves established streams open', async () => {
    await presentation.close();
    presentation = await serveWeb({
      port: 0,
      assetsDir,
      headlessUrl: upstreamUrl,
      httpLimits: { headerTimeoutMs: 200 },
      webHost,
    });
    const stream = await fetch(presentation.url + '/api/stream');
    expect((await fetch(presentation.url + '/api/slow')).status).toBe(504);
    await slowClosed;
    finishStream?.();
    expect(await stream.text()).toBe('first\nsecond\n');
  });
  it('surfaces the original bind failure without disturbing the serving listener', async () => {
    await expect(
      serveWeb({ port: presentation.port, host: '127.0.0.1', assetsDir, headlessUrl: upstreamUrl, webHost }),
    ).rejects.toMatchObject({ code: 'EADDRINUSE' });
    expect((await fetch(`${presentation.url}/api/health`)).status).toBe(200);
  });

  it('serves browser assets and forwards headless HTTP with its credential', async () => {
    expect(registration).toEqual({ origin: presentation.url, token: 'test-token', proof: 'test-token' });
    const asset = await fetch(`${presentation.url}/assets/app.js`);
    expect(asset.status).toBe(200);
    expect(await asset.text()).toContain('globalThis.cockpit');
    expect(asset.headers.get('cache-control')).toContain('immutable');
    for (const pathname of ['/index.html', '/session/saved']) {
      const entry = await fetch(presentation.url + pathname, { headers: { accept: 'text/html' } });
      expect(entry.status).toBe(200);
      expect(entry.headers.get('cache-control')).toBe('no-store');
    }
    const manifest = await fetch(`${presentation.url}/manifest.webmanifest`);
    expect(manifest.status).toBe(200);
    expect(manifest.headers.get('content-type')).toBe('application/manifest+json; charset=utf-8');
    expect(await manifest.json()).toMatchObject({ name: 'Po Cockpit' });

    const health = await fetch(`${presentation.url}/api/health`, {
      headers: { 'x-po-web-registration': 'browser-forgery' },
    });
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true, token: 'test-token' });
    for (const path of ['/api/remote/frontend', '/api/plugins/remote/frontend']) {
      expect((await fetch(`${presentation.url}${path}`, { method: 'POST' })).status).toBe(404);
    }
  });

  it('proxies public OAuth discovery and endpoint paths outside the API namespace', async () => {
    for (const requestPath of [
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-protected-resource/api/workspaces/work/sessions/session/mcp',
      '/oauth/authorize?client_id=test',
    ]) {
      const response = await fetch(`${presentation.url}${requestPath}`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ path: requestPath, token: 'test-token' });
    }
    const token = await fetch(`${presentation.url}/oauth/token`, { method: 'POST', body: 'grant_type=test' });
    expect(token.status).toBe(200);
    expect(await token.json()).toEqual({ path: '/oauth/token', token: 'test-token' });
    expect((await fetch(`${presentation.url}/oauth/register`, { method: 'POST' })).status).toBe(404);
  });

  it('guards host-only MCP management before injecting the headless credential', async () => {
    const management = '/api/workspaces/work/sessions/session/mcp/clients';
    expect((await fetch(`${presentation.url}${management}`, { method: 'POST', body: '{}' })).status).toBe(403);
    expect(
      (
        await fetch(`${presentation.url}${management}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-po-mcp-csrf': '1' },
          body: '{}',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${presentation.url}${management}`, {
          headers: { origin: 'https://attacker.example' },
        })
      ).status,
    ).toBe(403);

    const target = new URL(presentation.url);
    const rebound = await new Promise<number>((resolve, reject) => {
      const request = requestHttp(
        {
          hostname: target.hostname,
          port: target.port,
          path: management,
          headers: { host: 'attacker.example' },
        },
        (response) => {
          response.resume();
          response.once('end', () => resolve(response.statusCode ?? 0));
        },
      );
      request.once('error', reject);
      request.end();
    });
    expect(rebound).toBe(403);
  });
  it('validates device rename at the presentation origin before forwarding its credential', async () => {
    const target = new URL('/api/client-devices/test-device', presentation.url);
    const headers = { 'content-type': 'application/json', 'x-po-csrf': '1', origin: presentation.url };
    expect((await fetch(target, { method: 'PATCH', headers: { origin: presentation.url }, body: '{}' })).status).toBe(
      403,
    );
    expect(
      (
        await fetch(target, {
          method: 'PATCH',
          headers: { ...headers, origin: 'https://attacker.example' },
          body: '{}',
        })
      ).status,
    ).toBe(403);
    const rebound = await new Promise<number>((resolve, reject) => {
      const request = requestHttp(
        target,
        { method: 'PATCH', headers: { ...headers, host: 'attacker.example' } },
        (response) => {
          response.resume();
          response.once('end', () => resolve(response.statusCode ?? 0));
        },
      );
      request.once('error', reject);
      request.end('{}');
    });
    expect(rebound).toBe(403);
    const response = await fetch(target, { method: 'PATCH', headers, body: '{}' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ token: 'test-token', csrf: '1' });
  });

  it('never follows an upstream redirect carrying client metadata or the headless credential', async () => {
    const received = vi.fn();
    const outside = createServer((request, response) => {
      received(request.headers);
      response.end('outside');
    });
    redirectTarget = `${await listen(outside)}/provider`;
    try {
      const response = await fetch(`${presentation.url}/api/redirect`, {
        headers: { 'x-po-client-metadata': 'private-display-metadata' },
        redirect: 'manual',
      });
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe(redirectTarget);
      expect(received).not.toHaveBeenCalled();
    } finally {
      await closeServer(outside);
    }
  });

  it('streams headless HTTP responses without waiting for the upstream body to end', async () => {
    const pending = fetch(`${presentation.url}/api/stream`);
    await streamStarted;
    const streamed = await Promise.race([
      pending,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('The proxy buffered the stream.')), 1_000)),
    ]);
    const reader = streamed.body!.getReader();
    const first = await reader.read();
    expect(Buffer.from(first.value ?? []).toString('utf8')).toBe('first\n');

    finishStream?.();
    const second = await reader.read();
    expect(Buffer.from(second.value ?? []).toString('utf8')).toBe('second\n');
  });

  it('reports upstream truncation once and breaks the started response', async () => {
    const streamed = await fetch(`${presentation.url}/api/stream`);
    expect(streamed.status).toBe(200);
    upstream.closeAllConnections();
    await expect(streamed.text()).rejects.toThrow();
    await expect.poll(() => notices).toEqual([expect.stringContaining('headless request failed')]);
  });

  it('closes during an active stream and a pending headless request without waiting for either', async () => {
    const stream = await fetch(presentation.url + '/api/stream');
    const pending = fetch(presentation.url + '/api/slow');
    const interrupted = Promise.allSettled([stream.text(), pending]);
    await slowStarted;
    try {
      await Promise.race([
        presentation.close(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Shutdown blocked on HTTP')), 2_000)),
      ]);
      expect((await interrupted).map((result) => result.status)).toEqual(['rejected', 'rejected']);
      await Promise.all([upstreamStreamClosed, slowClosed]);
    } finally {
      upstream.closeAllConnections();
    }
  });
  it('reports upstream failure once and sends 502 before headers', async () => {
    const pending = fetch(`${presentation.url}/api/slow`);
    await slowStarted;
    upstream.closeAllConnections();
    expect((await pending).status).toBe(502);
    expect(notices).toEqual([expect.stringContaining('headless request failed')]);
  });

  it('stays quiet when the browser aborts mid-response', async () => {
    const target = new URL(presentation.url);
    let unexpectedError: Error | undefined;
    const first = await new Promise<string>((resolve, reject) => {
      let aborted = false;
      const client = requestHttp(
        { hostname: target.hostname, method: 'GET', path: '/api/stream', port: target.port },
        (response) => {
          response.once('data', (chunk: Buffer) => {
            // Exactly what a page reload does to every in-flight proxied request.
            aborted = true;
            client.destroy();
            resolve(chunk.toString('utf8'));
          });
        },
      );
      // The abort surfaces on the client socket; reject unexpected errors.
      client.once('error', (error: NodeJS.ErrnoException) => {
        if (!aborted || (error.code !== 'ECONNRESET' && error.code !== 'ERR_STREAM_PREMATURE_CLOSE')) {
          unexpectedError = error;
          reject(error);
        }
      });
      client.end();
      setTimeout(() => reject(new Error('The proxy never streamed a chunk.')), 2_000).unref();
    });
    expect(first).toBe('first\n');

    await upstreamStreamClosed;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(unexpectedError).toBeUndefined();
    expect(notices).toEqual([]);
  });

  it('cancels upstream work when the browser aborts before the response starts', async () => {
    const target = new URL(presentation.url);
    let aborted = false;
    let unexpectedError: Error | undefined;
    const client = requestHttp({ hostname: target.hostname, method: 'GET', path: '/api/slow', port: target.port });
    client.once('error', (error: NodeJS.ErrnoException) => {
      if (!aborted || (error.code !== 'ECONNRESET' && error.code !== 'ERR_STREAM_PREMATURE_CLOSE')) {
        unexpectedError = error;
      }
    });
    client.end();
    await slowStarted;
    aborted = true;
    client.destroy();

    await Promise.race([
      slowClosed,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('The proxy left the headless request running.')), 2_000).unref(),
      ),
    ]);
    expect(unexpectedError).toBeUndefined();
    expect(notices).toEqual([]);
  });

  it('keeps authority-like request paths on the configured headless origin', async () => {
    const response = await rawGet(presentation.url, '//attacker.invalid/api/health');

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ ok: true, token: 'test-token' });
  });

  it.each([undefined, 'a'.repeat(64)])(
    'forwards only the supplied Desktop proof on WebSocket upgrades (%s)',
    async (proof) => {
      const forwarded = new Promise<string | string[] | undefined>((resolve) => {
        upstreamSockets.once('connection', (_socket, request) => resolve(request.headers['x-po-desktop']));
      });
      const socket = new WebSocket(`${presentation.url.replace('http', 'ws')}/api/ws`, {
        headers: proof === undefined ? {} : { 'x-po-desktop': proof },
      });
      try {
        await new Promise<void>((resolve, reject) => {
          socket.once('open', resolve);
          socket.once('error', reject);
        });
        expect(await forwarded).toBe(proof);
      } finally {
        socket.close();
      }
    },
  );

  it('relays the browser protocol WebSocket without owning session state', async () => {
    const socket = new WebSocket(`${presentation.url.replace('http', 'ws')}/api/ws`);
    const received = new Promise<string>((resolve, reject) => {
      socket.once('error', reject);
      socket.once('message', (data) => {
        const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
        resolve(bytes.toString());
      });
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    socket.send('protocol-frame');
    expect(await received).toBe('protocol-frame');
    socket.close();
  });

  it('keeps capped registration retries alive beyond sixty seconds and cancels them on close', async () => {
    await presentation.close();
    const originalFetch = globalThis.fetch;
    const relay = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal('fetch', relay);
    vi.useFakeTimers();
    try {
      presentation = await serveWeb({ port: 0, assetsDir, headlessUrl: upstreamUrl, webHost });
      await vi.advanceTimersByTimeAsync(65_000);
      const attempts = relay.mock.calls.length;
      expect(attempts).toBeGreaterThan(10);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(relay.mock.calls.length).toBeGreaterThan(attempts);
      await presentation.close();
      const closedAttempts = relay.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(relay).toHaveBeenCalledTimes(closedAttempts);
    } finally {
      vi.useRealTimers();
      globalThis.fetch = originalFetch;
    }
  });

  it('retries a failed initial registration until registration itself succeeds and cancels on close', async () => {
    await presentation.close();
    registration = undefined;
    registrationAttempts = 0;
    registrationFailures = 2;
    presentation = await serveWeb({
      port: 0,
      assetsDir,
      headlessUrl: upstreamUrl,
      headlessToken: 'test-token',
      webHost,
    });
    await vi.waitFor(() => expect(registration?.origin).toBe(presentation.url), { timeout: 3_000 });
    expect(registrationAttempts).toBe(3);
    await presentation.close();
    expect(notices.filter((notice) => notice.includes('registration failed'))).toHaveLength(0);
  });

  it('registers a restarted child without any browser socket and unsubscribes on close', async () => {
    await presentation.close();
    const entry = path.join(assetsDir, 'headless.mjs');
    fs.writeFileSync(
      entry,
      `
      import { createServer } from 'node:http';
      let registered = false;
      let attempts = 0;
      const port = Number(process.argv[process.argv.indexOf('--web') + 1]);
      createServer((request, response) => {
        if (request.url === '/api/health') {
          response.end(JSON.stringify({ ok: true, role: 'hub' }));
        } else if (request.url === '/api/remote/frontend') {
          attempts++;
          registered = attempts > 1;
          response.writeHead(registered ? 200 : 503);
          response.end();
        } else if (request.url === '/exit') {
          response.end(() => process.exit(75));
        } else {
          response.writeHead(registered ? 200 : 403);
          response.end(String(process.pid));
        }
      }).listen(port, '127.0.0.1');
    `,
    );
    const probe = createServer();
    const endpoint = await listen(probe);
    await closeServer(probe);
    const headless = await startHeadless({
      host: headlessHost,
      url: endpoint,
      environment: { ...process.env, PO_SERVER_COMMAND: entry },
      onNotice: () => {},
    });
    const remove = vi.fn();
    try {
      presentation = await serveWeb({
        port: 0,
        webHost,
        assetsDir,
        headlessUrl: headless.url,
        headlessToken: headless.token,
        onHeadlessReady: (callback) => {
          const unsubscribe = headless.onReady(callback);
          return () => {
            remove();
            unsubscribe();
          };
        },
      });
      await vi.waitFor(async () => expect((await fetch(`${presentation.url}/api/protected`)).status).toBe(200));
      const firstPid = await (await fetch(`${presentation.url}/api/protected`)).text();
      expect((await fetch(`${headless.url}/exit`)).status).toBe(200);
      await vi.waitFor(
        async () => {
          const response = await fetch(`${presentation.url}/api/protected`);
          expect(response.status).toBe(200);
          expect(await response.text()).not.toBe(firstPid);
        },
        { timeout: 5_000 },
      );
      await presentation.close();
      expect(remove).toHaveBeenCalledOnce();
    } finally {
      await presentation.close();
      await headless.close();
    }
  });

  it('closes relayed sockets with 1012 when the headless server restarts, then registers again', async () => {
    const socket = new WebSocket(`${presentation.url.replace('http', 'ws')}/api/ws`);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    // The relay dials upstream after the browser socket opens; wait until it has.
    for (let attempt = 0; attempt < 100 && upstreamSockets.clients.size === 0; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    const closed = new Promise<number>((resolve) => socket.once('close', (code) => resolve(code)));
    registration = undefined;
    for (const upstreamSocket of upstreamSockets.clients) upstreamSocket.terminate();

    expect(await closed).toBe(1012);
    // Read through a function so the reset above does not narrow the type to undefined.
    const registered = (): typeof registration => registration;
    for (let attempt = 0; attempt < 100 && registered() === undefined; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    expect(registered()?.origin).toBe(presentation.url);
  });

  it('suppresses cancelled upstream WebSocket errors when the browser disconnects during handshake', async () => {
    const localNotices: string[] = [];
    let markUpgradeArrived: (() => void) | undefined;
    const upgradeArrived = new Promise<void>((resolve) => {
      markUpgradeArrived = resolve;
    });
    let markUpstreamClosed: (() => void) | undefined;
    const upstreamClosed = new Promise<void>((resolve) => {
      markUpstreamClosed = resolve;
    });
    const heldSockets = new Set<import('node:stream').Duplex>();
    const stalledUpstream = createServer((request, response) => {
      if (request.url === '/api/remote/frontend' && request.method === 'POST') {
        request.resume();
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    stalledUpstream.on('upgrade', (_request, socket) => {
      heldSockets.add(socket);
      socket.resume();
      socket.once('end', () => socket.end());
      socket.once('close', () => {
        heldSockets.delete(socket);
        markUpstreamClosed?.();
      });
      markUpgradeArrived?.();
    });
    const stalledUrl = await listen(stalledUpstream);
    const localPresentation = await serveWeb({
      port: 0,
      assetsDir,
      headlessUrl: stalledUrl,
      onNotice: (message) => localNotices.push(message),
      webHost,
    });
    try {
      const browser = new WebSocket(`${localPresentation.url.replace('http', 'ws')}/api/ws`);
      await new Promise<void>((resolve, reject) => {
        browser.once('open', resolve);
        browser.once('error', reject);
      });
      await upgradeArrived;
      browser.close();
      await upstreamClosed;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(localNotices.filter((message) => message.includes('dev proxy socket'))).toEqual([]);
    } finally {
      await localPresentation.close();
      for (const socket of heldSockets) socket.destroy();
      await closeServer(stalledUpstream);
    }
  });

  it('suppresses cancelled upstream WebSocket errors on close and refuses upgrades with 503 during shutdown', async () => {
    const localNotices: string[] = [];
    const originalFetch = globalThis.fetch;
    let registrationCalls = 0;
    let markReregisterInFlight: (() => void) | undefined;
    const reregisterInFlight = new Promise<void>((resolve) => {
      markReregisterInFlight = resolve;
    });
    let releaseReregister: (() => void) | undefined;
    const reregisterGate = new Promise<void>((resolve) => {
      releaseReregister = resolve;
    });
    let upgradeCount = 0;
    let markUpgradeArrived: (() => void) | undefined;
    const upgradeArrived = new Promise<void>((resolve) => {
      markUpgradeArrived = resolve;
    });
    let markUpstreamClosed: (() => void) | undefined;
    const upstreamClosed = new Promise<void>((resolve) => {
      markUpstreamClosed = resolve;
    });
    const heldSockets = new Set<import('node:stream').Duplex>();
    const stalledUpstream = createServer((_request, response) => {
      response.writeHead(404);
      response.end();
    });
    stalledUpstream.on('upgrade', (_request, socket) => {
      upgradeCount += 1;
      heldSockets.add(socket);
      socket.resume();
      socket.once('end', () => socket.end());
      socket.once('close', () => {
        heldSockets.delete(socket);
        markUpstreamClosed?.();
      });
      markUpgradeArrived?.();
    });
    const stalledUrl = await listen(stalledUpstream);
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (href.startsWith(stalledUrl) && href.endsWith('/api/remote/frontend')) {
        registrationCalls += 1;
        if (registrationCalls === 1) return new Response(null, { status: 503 });
        markReregisterInFlight?.();
        await reregisterGate;
        return new Response(null, { status: 503 });
      }
      return originalFetch(input, init);
    });
    const localPresentation = await serveWeb({
      port: 0,
      assetsDir,
      headlessUrl: stalledUrl,
      onNotice: (message) => localNotices.push(message),
      webHost,
    });
    try {
      await reregisterInFlight;
      const browser = new WebSocket(`${localPresentation.url.replace('http', 'ws')}/api/ws`);
      await new Promise<void>((resolve, reject) => {
        browser.once('open', resolve);
        browser.once('error', reject);
      });
      await upgradeArrived;

      const closingServer = localPresentation.close();
      const duringShutdown = new WebSocket(`${localPresentation.url.replace('http', 'ws')}/api/ws`);
      const rejectedStatus = await new Promise<number>((resolve, reject) => {
        duringShutdown.once('unexpected-response', (_request, response) => {
          response.resume();
          duringShutdown.terminate();
          resolve(response.statusCode ?? 0);
        });
        duringShutdown.once('open', () => reject(new Error('Expected upgrade during shutdown to be rejected.')));
        duringShutdown.once('error', reject);
      });
      expect(rejectedStatus).toBe(503);
      expect(upgradeCount).toBe(1);

      releaseReregister?.();
      await closingServer;
      await upstreamClosed;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(localNotices.filter((message) => message.includes('dev proxy socket'))).toEqual([]);
    } finally {
      releaseReregister?.();
      await localPresentation.close();
      globalThis.fetch = originalFetch;
      for (const socket of heldSockets) socket.destroy();
      await closeServer(stalledUpstream);
    }
  });

  it('reports upstream WebSocket failure and closes the browser socket with 1012 while active', async () => {
    const localNotices: string[] = [];
    const failingUpstream = createServer((request, response) => {
      if (request.url === '/api/remote/frontend' && request.method === 'POST') {
        request.resume();
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    failingUpstream.on('upgrade', (_request, socket) => {
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    });
    const failingUrl = await listen(failingUpstream);
    const failingPort = new URL(failingUrl).port;
    const localPresentation = await serveWeb({
      port: 0,
      assetsDir,
      headlessUrl: failingUrl,
      onNotice: (message) => localNotices.push(message),
      webHost,
    });
    try {
      const browser = new WebSocket(`${localPresentation.url.replace('http', 'ws')}/api/ws`);
      const closeCode = new Promise<number>((resolve, reject) => {
        browser.once('close', (code) => resolve(code));
        browser.once('error', reject);
      });
      expect(await closeCode).toBe(1012);
      expect(
        localNotices.filter((message) => message.includes(`dev proxy socket to port ${failingPort} failed:`)),
      ).toHaveLength(1);
    } finally {
      await localPresentation.close();
      await closeServer(failingUpstream);
    }
  });

  it('does not let an older registration POST satisfy a newer headless ready generation', async () => {
    let registrationCount = 0;
    let inFlight = 0;
    let maxConcurrent = 0;
    let releaseSecond: (() => void) | undefined;
    let markSecondArrived: (() => void) | undefined;
    const secondArrived = new Promise<void>((resolve) => {
      markSecondArrived = resolve;
    });
    const upstream = createServer((request, response) => {
      if (request.url === '/api/remote/frontend' && request.method === 'POST') {
        request.resume();
        registrationCount += 1;
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        const attempt = registrationCount;
        let finished = false;
        const finish = (): void => {
          if (finished) return;
          finished = true;
          inFlight -= 1;
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: true }));
        };
        if (attempt === 2) {
          releaseSecond = finish;
          markSecondArrived?.();
          return;
        }
        finish();
        return;
      }
      response.writeHead(404);
      response.end();
    });
    const upstreamUrl = await listen(upstream);
    let triggerReady: (() => void) | undefined;
    const localPresentation = await serveWeb({
      port: 0,
      webHost,
      assetsDir,
      headlessUrl: upstreamUrl,
      headlessToken: 'generation-token',
      onHeadlessReady: (callback) => {
        triggerReady = callback;
        return () => {
          triggerReady = undefined;
        };
      },
    });
    try {
      expect(registrationCount).toBe(1);
      // First replacement becomes ready: starts 2nd POST (held open).
      triggerReady?.();
      await secondArrived;
      // Second replacement becomes ready while 2nd POST is still in-flight.
      triggerReady?.();
      // Older 2nd POST succeeds; must NOT satisfy the newer generation request.
      releaseSecond?.();
      await vi.waitFor(() => expect(registrationCount).toBe(3), { timeout: 5_000 });
      expect(maxConcurrent).toBe(1);

      await localPresentation.close();
      // No registration work after close.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(registrationCount).toBe(3);
    } finally {
      releaseSecond?.();
      await localPresentation.close();
      await closeServer(upstream);
    }
  });

  it('returns HTTP 503 with Degraded diagnostics on /api/health when supervised worker is Degraded', async () => {
    const upstream = createServer((request, response) => {
      if (request.url === '/api/health') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true, role: 'hub' }));
        return;
      }
      response.writeHead(404);
      response.end();
    });
    const upstreamUrl = await listen(upstream);
    let workerState: 'Ready' | 'Degraded' = 'Ready';
    const snapshot = () => ({
      state: workerState,
      generation: 3,
      consecutiveProbeFailures: 3,
      crashesInWindow: 6,
      recyclesInWindow: 0,
      ...(workerState === 'Degraded'
        ? { reason: 'headless server keeps exiting (code 1); entering Degraded state' }
        : {}),
      lastTransitionAt: 1_700_000_000_000,
    });
    const localPresentation = await serveWeb({
      port: 0,
      assetsDir,
      headlessUrl: upstreamUrl,
      headlessToken: 'health-token',
      getHeadlessHealth: snapshot,
      webHost,
    });
    try {
      const healthy = await fetch(`${localPresentation.url}/api/health`);
      expect(healthy.status).toBe(200);
      expect(await healthy.json()).toEqual({ ok: true, role: 'hub' });

      workerState = 'Degraded';
      const degraded = await fetch(`${localPresentation.url}/api/health`);
      expect(degraded.status).toBe(503);
      expect(await degraded.json()).toEqual({
        ok: false,
        role: 'web',
        state: 'Degraded',
        headless: snapshot(),
      });
    } finally {
      await localPresentation.close();
      await closeServer(upstream);
    }
  });

  it('resolves PO_WEB_DIST and PO_WEB_PACKAGE_ROOT from webHost.environment', async () => {
    const customDist = fs.mkdtempSync(path.join(os.tmpdir(), 'po-web-env-dist-'));
    const customPackageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'po-web-env-root-'));
    fs.mkdirSync(path.join(customPackageRoot, 'dist', 'pwa'), { recursive: true });
    fs.writeFileSync(path.join(customDist, 'index.html'), '<!doctype html><title>env-dist</title>');
    fs.writeFileSync(path.join(customPackageRoot, 'dist', 'pwa', 'manifest.webmanifest'), '{"name":"env-pwa"}');

    const localPresentation = await serveWeb({
      port: 0,
      headlessUrl: 'http://127.0.0.1:1',
      webHost: createNodeWebServerHost({
        PO_WEB_DIST: customDist,
        PO_WEB_PACKAGE_ROOT: customPackageRoot,
      }),
    });
    try {
      const indexResponse = await fetch(`${localPresentation.url}/`, { headers: { accept: 'text/html' } });
      expect(indexResponse.status).toBe(200);
      expect(await indexResponse.text()).toContain('<title>env-dist</title>');

      const manifestResponse = await fetch(`${localPresentation.url}/manifest.webmanifest`);
      expect(manifestResponse.status).toBe(200);
      expect(await manifestResponse.text()).toBe('{"name":"env-pwa"}');
    } finally {
      await localPresentation.close();
      fs.rmSync(customDist, { recursive: true, force: true });
      fs.rmSync(customPackageRoot, { recursive: true, force: true });
    }
  });
});
