import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import {
  createDevProxyStoreAsync,
  createRemoteAccessStoreAsync,
  createRemoteRuntime,
  defaultRemoteStateDir,
  type LoopbackProbe,
} from '@agimon-ai/po-remote';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { cliHost, createCliPlatform } from '../../src/bin/hostBootstrap';

describe('CLI remote host bindings', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('forwards GET, streaming POST, headers, 204, and abort through cliHost.remoteHost.devProxyTransport', async () => {
    const server = createServer(async (req, res) => {
      if (req.url === '/no-content') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === '/slow') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('partial');
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      res.setHeader('set-cookie', ['a=1; Path=/', 'b=2; Path=/app']);
      res.setHeader('location', '/redirected');
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end(`${req.method} ${req.url} host=${req.headers.host ?? ''} body=${Buffer.concat(chunks).toString('utf8')}`);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');

    const getRes = await cliHost.remoteHost.devProxyTransport({
      host: '127.0.0.1',
      port: address.port,
      path: '/hello?x=1',
      method: 'GET',
      headers: { host: `127.0.0.1:${String(address.port)}` },
      body: null,
    });
    expect(getRes.status).toBe(200);
    expect(getRes.headers['set-cookie']).toEqual(['a=1; Path=/', 'b=2; Path=/app']);
    expect(getRes.headers.location).toBe('/redirected');
    expect(await new Response(getRes.body).text()).toBe(`GET /hello?x=1 host=127.0.0.1:${String(address.port)} body=`);

    const postBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('stream-'));
        controller.enqueue(new TextEncoder().encode('payload'));
        controller.close();
      },
    });
    const postRes = await cliHost.remoteHost.devProxyTransport({
      host: '127.0.0.1',
      port: address.port,
      path: '/submit',
      method: 'POST',
      headers: { host: 'custom.local', 'content-type': 'text/plain' },
      body: postBody,
    });
    expect(postRes.status).toBe(200);
    expect(await new Response(postRes.body).text()).toBe('POST /submit host=custom.local body=stream-payload');

    const noContent = await cliHost.remoteHost.devProxyTransport({
      host: '127.0.0.1',
      port: address.port,
      path: '/no-content',
      method: 'GET',
      headers: { host: `127.0.0.1:${String(address.port)}` },
      body: null,
    });
    expect(noContent.status).toBe(204);
    expect(noContent.body).toBeNull();

    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(
      cliHost.remoteHost.devProxyTransport({
        host: '127.0.0.1',
        port: address.port,
        path: '/slow',
        method: 'GET',
        headers: { host: `127.0.0.1:${String(address.port)}` },
        body: null,
        signal: controller.signal,
      }),
    ).rejects.toThrow();
  });

  it('wires createDevProxyStoreAsync and hostNetwork loopbackProbe', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'po-cli-remote-wiring-'));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const platform = createCliPlatform({ homeDirectory: tmp, temporaryDirectory: tmp });
    const hostFiles = platform.env(tmp);
    const stateDir = defaultRemoteStateDir(cliHost.path, tmp, {});
    const store = await createDevProxyStoreAsync(hostFiles, { path: cliHost.path, stateDir }, BACKGROUND_CONTEXT);
    await store.save({ name: 'app', port: 4173, createdAt: 1 });
    expect(store.find('app')?.port).toBe(4173);

    const server = createServer((_req, res) => res.end('ok'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');

    const connectSocket = platform.hostNetwork?.connectSocket?.bind(platform.hostNetwork);
    expect(connectSocket).toBeDefined();
    const probe: LoopbackProbe = async (host, port, signal) => {
      try {
        await cliHost.run(Effect.scoped(connectSocket!(host, port)), { signal });
        return true;
      } catch (error) {
        expect(error).toMatchObject({ cause: { code: 'ECONNREFUSED' } });
        return false;
      }
    };
    const ac = new AbortController();
    expect(await probe('127.0.0.1', address.port, ac.signal)).toBe(true);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(await probe('127.0.0.1', address.port, ac.signal)).toBe(false);
  });

  it('wires createRemoteAccessStoreAsync through createRemoteRuntime with private atomic persistence', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'po-cli-remote-store-'));
    cleanups.push(() => fs.rmSync(tmp, { recursive: true, force: true }));

    const stateDir = defaultRemoteStateDir(cliHost.path, tmp, {});
    const platform = createCliPlatform({ homeDirectory: tmp, temporaryDirectory: tmp });
    const hostFiles = platform.env(tmp);
    const makeRuntime = async () => {
      const runtime = createRemoteRuntime({
        path: cliHost.path,
        asyncContext: cliHost.asyncContext,
        hostCrypto: cliHost.hostCrypto,
        devProxyStore: await createDevProxyStoreAsync(hostFiles, { path: cliHost.path, stateDir }, BACKGROUND_CONTEXT),
        remoteAccessStore: await createRemoteAccessStoreAsync(
          hostFiles,
          { path: cliHost.path, stateDir, hostProcess: platform.hostProcess },
          BACKGROUND_CONTEXT,
        ),
        createRemoteServer: cliHost.remoteHost.createRemoteServer,
        createWebSocketServer: cliHost.remoteHost.createWebSocketServer,
        homeDirectory: tmp,
        environment: {},
        registrationToken: 'wiring-token',
        bundleTrust: () => undefined,
        onNotice: () => undefined,
        forward: async () => new Response(null, { status: 204 }),
        acceptProtocol: () => false,
      });
      cleanups.push(() => runtime.close());
      return runtime;
    };

    const first = await makeRuntime();
    const updated = await first.remote.updateSettings({
      tunnel: { kind: 'named', hostname: 'wiring.example.com', tokenFile: path.join(tmp, 'token') },
    });
    expect(updated.tunnel).toEqual({
      kind: 'named',
      hostname: 'wiring.example.com',
      tokenFile: path.join(tmp, 'token'),
    });

    const settingsPath = path.join(stateDir, 'remote-access.json');
    expect(fs.existsSync(settingsPath)).toBe(true);
    if (process.platform !== 'win32') {
      expect(fs.statSync(settingsPath).mode & 0o077).toBe(0);
      fs.chmodSync(settingsPath, 0o644);
    }

    const reloaded = await makeRuntime();
    expect(reloaded.remote.state().settings.tunnel).toEqual({
      kind: 'named',
      hostname: 'wiring.example.com',
      tokenFile: path.join(tmp, 'token'),
    });
    if (process.platform !== 'win32') {
      expect(fs.statSync(settingsPath).mode & 0o077).toBe(0);
    }
  });
});
