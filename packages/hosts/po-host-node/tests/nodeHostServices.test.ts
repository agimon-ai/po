import crypto from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { getEventListeners, once } from 'node:events';
import { realpathSync } from 'node:fs';
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import http2 from 'node:http2';
import { createRequire, findPackageJSON } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { constants, performance, PerformanceObserver } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { getHeapStatistics } from 'node:v8';

import {
  AsyncContext,
  ExecutionEnvFactory,
  HostCrypto,
  HostNetwork,
  HostProcess,
  HostRuntime,
  HostTerminal,
  ModuleLoader,
  RuntimeMetrics,
  WorkerThreads,
} from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { Effect } from 'effect';
import { describe, it, expect, vi } from 'vitest';

import { runExecutable } from '../src/services/nodeHostProcess';
import { nodeModuleLoader } from '../src/services/nodeModuleLoader';
import { createNodePlatform, createNodePlatformBaseLayer } from '../src/services/nodePlatform';
import { createNodeTerminal } from '../src/services/nodeTerminal';

const platform = createNodePlatformBaseLayer({ temporaryDirectory: 'custom' });
const parent = new URL(import.meta.url);

describe('Node platform host bindings', () => {
  it.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')(
    'creates recordings under the admitted temporary root',
    async () => {
      const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), 'po-admitted-'));
      try {
        const factory = await Effect.runPromise(
          Effect.provide(ExecutionEnvFactory, createNodePlatformBaseLayer({ temporaryDirectory })),
        );
        for (const files of [factory.create(), createNodePlatform({ temporaryDirectory }).env(process.cwd())]) {
          const result = await files.createTempDir('po-recordings-', BACKGROUND_CONTEXT);
          if (!result.ok) throw result.error;
          expect(path.dirname(result.value)).toBe(temporaryDirectory);
        }
      } finally {
        await rm(temporaryDirectory, { recursive: true, force: true });
      }
    },
  );
  it('captures UTF-8 output and retains native exit and buffer errors', async () => {
    const args = ['-e', 'process.stdout.write(process.argv[1])', 'é & $HOME'];
    await expect(runExecutable(process.execPath, args, {})).resolves.toEqual({ stdout: 'é & $HOME', stderr: '' });
    await expect(runExecutable(process.execPath, args, { maxBuffer: 1 })).rejects.toMatchObject({
      code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
    });
    await expect(runExecutable(process.execPath, ['-e', 'process.exitCode = 7'], {})).rejects.toMatchObject({
      code: 7,
      killed: false,
      signal: null,
    });
  });
  it('uses native process details and preserves the secure temporary root policy', async () => {
    const [host, runtime] = await Effect.runPromise(Effect.provide(Effect.all([HostProcess, HostRuntime]), platform));
    expect(host.pid).toBe(process.pid);
    expect(host.cwd()).toBe(process.cwd());
    expect(host.hostname!()).toBe(os.hostname());
    expect(host.isProcessAlive!(process.pid)).toBe(true);
    expect(runtime.temporaryDirectory).toBe(['linux', 'darwin'].includes(process.platform) ? 'custom' : undefined);
    expect(await host.fileMode!(import.meta.filename)).toBe((await stat(parent)).mode & 0o7777);
    await expect(host.fileMode!(import.meta.filename + '.missing')).rejects.toMatchObject({ code: 'ENOENT' });
    const callback = vi.fn();
    const dispose = host.onSignal!('SIGTERM', callback);
    expect(process.listeners('SIGTERM')).toContain(callback);
    dispose();
    expect(process.listeners('SIGTERM')).not.toContain(callback);
    const disconnect = vi.fn();
    const disposeDisconnect = host.onDisconnect!(disconnect);
    expect(process.listeners('disconnect')).toContain(disconnect);
    disposeDisconnect();
    expect(process.listeners('disconnect')).not.toContain(disconnect);
    const exit = vi.fn();
    const disposeExit = host.onExit!(exit);
    expect(process.listeners('exit')).toContain(exit);
    disposeExit();
    expect(process.listeners('exit')).not.toContain(exit);
  });

  it('isolates concurrent async contexts and restores the previous value', async () => {
    const context = (await Effect.runPromise(Effect.provide(AsyncContext, platform))).create<number>();
    expect(
      await Promise.all(
        [1, 2].map((value) =>
          context.run(value, async () => {
            await Promise.resolve();
            return context.current();
          }),
        ),
      ),
    ).toEqual([1, 2]);
    expect(context.current()).toBeUndefined();
  });

  it('only accepts canonical DER P-256 SPKI public keys', async () => {
    const host = await Effect.runPromise(Effect.provide(HostCrypto, platform));
    const encoding = { format: 'der', type: 'spki' } as const;
    const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const der = new Uint8Array(pair.publicKey.export(encoding));
    expect(host.isP256Spki(der)).toBe(true);
    expect(host.isP256Spki(der.slice(0, -1))).toBe(false);
    expect(host.isP256Spki(Uint8Array.of(...der, 0))).toBe(false);
    expect(host.isP256Spki(der.slice().fill(0, -64))).toBe(false);
    expect(host.isP256Spki(pair.privateKey.export({ format: 'der', type: 'pkcs8' }))).toBe(false);
    const otherCurve = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    expect(host.isP256Spki(otherCurve.publicKey.export(encoding))).toBe(false);
    expect(host.isP256Spki(crypto.generateKeyPairSync('ed25519').publicKey.export(encoding))).toBe(false);
  });

  it('matches Node byte operations, authentication tags and PEM key formats', async () => {
    const host = await Effect.runPromise(Effect.provide(HostCrypto, platform));
    const key = host.randomBytes(32),
      iv = host.randomBytes(12),
      data = Buffer.from('payload'),
      aad = Buffer.from('header');
    expect(host.sha256Sync!(data)).toEqual(crypto.createHash('sha256').update(data).digest());
    expect(host.hmacSha256Sync!(key, data)).toEqual(crypto.createHmac('sha256', key).update(data).digest());
    expect(host.hkdfSync!('sha256', key, iv, data, 16)).toEqual(
      new Uint8Array(crypto.hkdfSync('sha256', key, iv, data, 16)),
    );
    expect(() => host.timingSafeEqual(data, key)).toThrow();
    const native = crypto.createCipheriv('aes-256-gcm', key, iv);
    native.setAAD(aad);
    const encrypted = host.cipheriv!('encrypt', key, iv, data, aad);
    expect(encrypted).toEqual(Buffer.concat([native.update(data), native.final(), native.getAuthTag()]));
    expect(host.cipheriv!('decrypt', key, iv, encrypted, aad)).toEqual(data);
    expect(() => host.cipheriv!('decrypt', key, iv, encrypted, data)).toThrow();
    const peer = crypto.createECDH('prime256v1');
    const exchange = host.ecdh!('prime256v1');
    expect(exchange.computeSecret(peer.generateKeys())).toEqual(peer.computeSecret(exchange.publicKey));
    const keys = host.generateKeyPairSync!('prime256v1');
    const signature = host.signSync!('sha256', data, keys.privateKey, 'ieee-p1363');
    expect(crypto.verify('sha256', data, { key: keys.publicKey, dsaEncoding: 'ieee-p1363' }, signature)).toBe(true);
    expect(host.verifySync!('sha256', data, keys.publicKey, signature, 'ieee-p1363')).toBe(true);
  });

  it('matches native package lookup and rejects denied manifests', () => {
    const parent = new URL(import.meta.url);
    const expected = findPackageJSON('effect', parent);
    expect(expected).toBeDefined();
    expect(nodeModuleLoader().findPackageJSON?.('effect', parent)).toBe(expected);
    const denied = nodeModuleLoader(() => false);
    expect(() => denied.findPackageJSON?.('effect', parent)).toThrow('Module not admitted by host');
  });

  it('validates resolved local entry points and decodes exports', async () => {
    const loader = await Effect.runPromise(Effect.provide(ModuleLoader, platform));
    expect(loader.isBuiltin('node:os')).toBe(true);
    expect(loader.resolve('../package.json', parent)).toBe(createRequire(parent).resolve('../package.json'));
    expect(loader.createRequire(parent)('../package.json', (value) => Object.keys(Object(value)))).toContain('name');
    expect(() => loader.createRequire(parent)('node:os', String)).toThrow();
    await expect(loader.importLocal(new URL('data:text/javascript,export default 1'), String)).rejects.toThrow();
    const restricted = await Effect.runPromise(
      Effect.provide(ModuleLoader, createNodePlatformBaseLayer({ admitModule: () => false })),
    );
    expect(() => restricted.createRequire(parent)('../package.json', String)).toThrow(/not admitted/);
    await expect(restricted.importLocal(parent, String)).rejects.toThrow(/not admitted/);
  });

  it('reloads rebuilt siblings with fresh true, preserves unrelated cache, and does not evict denied paths', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'po-module-loader-fresh-'));
    const pluginDir = path.join(tempRoot, 'plugin');
    const prefixSiblingDir = path.join(tempRoot, 'plugin-other');
    const entryPath = path.join(pluginDir, 'entry.cjs');
    const siblingPath = path.join(pluginDir, 'sibling.cjs');
    const deniedSiblingPath = path.join(pluginDir, 'denied.cjs');
    const unrelatedPath = path.join(prefixSiblingDir, 'unrelated.cjs');
    const nativeRequire = createRequire(import.meta.url);
    try {
      await mkdir(pluginDir);
      await mkdir(prefixSiblingDir);
      await writeFile(siblingPath, 'module.exports = { version: 1 };' + String.fromCharCode(10));
      await writeFile(entryPath, "module.exports = require('./sibling.cjs');" + String.fromCharCode(10));
      await writeFile(deniedSiblingPath, 'module.exports = { denied: true };' + String.fromCharCode(10));
      await writeFile(unrelatedPath, 'module.exports = { unrelated: true };' + String.fromCharCode(10));

      const canonicalEntry = realpathSync(entryPath);
      const canonicalSibling = realpathSync(siblingPath);
      const canonicalDeniedSibling = realpathSync(deniedSiblingPath);
      const canonicalUnrelated = realpathSync(unrelatedPath);
      const parentUrl = pathToFileURL(canonicalEntry);

      const decodeVersion = (value: unknown) => (value as { version: number }).version;
      let allowEntry = true;
      const loader = nodeModuleLoader((candidate) => {
        if (candidate === canonicalDeniedSibling) return false;
        if (candidate === canonicalEntry) return allowEntry;
        return true;
      });
      const req = loader.createRequire(parentUrl);

      // Prime all three modules in require.cache.
      expect(req(canonicalEntry, decodeVersion)).toBe(1);
      nativeRequire(canonicalDeniedSibling);
      nativeRequire(canonicalUnrelated);
      const cachedDeniedRef = nativeRequire.cache[canonicalDeniedSibling];
      const cachedUnrelatedRef = nativeRequire.cache[canonicalUnrelated];
      expect(cachedDeniedRef).toBeDefined();
      expect(cachedUnrelatedRef).toBeDefined();

      // Update sibling on disk; default load returns cached value.
      await writeFile(siblingPath, 'module.exports = { version: 2 };' + String.fromCharCode(10));
      expect(req(canonicalEntry, decodeVersion)).toBe(1);

      // fresh: true reloads entry and sibling, preserves unrelated (prefix-similar dir) and denied sibling.
      expect(req(canonicalEntry, decodeVersion, { fresh: true })).toBe(2);
      expect(nativeRequire.cache[canonicalUnrelated]).toBe(cachedUnrelatedRef);
      expect(nativeRequire.cache[canonicalDeniedSibling]).toBe(cachedDeniedRef);

      // Denied entry path throws and does not evict already-cached entry or admitted sibling.
      const cachedEntryRef = nativeRequire.cache[canonicalEntry];
      const cachedSiblingRef = nativeRequire.cache[canonicalSibling];
      await writeFile(siblingPath, 'module.exports = { version: 3 };' + String.fromCharCode(10));
      allowEntry = false;
      expect(() => req(canonicalEntry, decodeVersion, { fresh: true })).toThrow(/not admitted/);
      expect(nativeRequire.cache[canonicalEntry]).toBe(cachedEntryRef);
      expect(nativeRequire.cache[canonicalSibling]).toBe(cachedSiblingRef);
      expect(nativeRequire.cache[canonicalUnrelated]).toBe(cachedUnrelatedRef);
      expect(nativeRequire.cache[canonicalDeniedSibling]).toBe(cachedDeniedRef);
    } finally {
      for (const file of [entryPath, siblingPath, deniedSiblingPath, unrelatedPath]) {
        delete nativeRequire.cache[file];
        try {
          delete nativeRequire.cache[realpathSync(file)];
        } catch {
          // ignore missing files
        }
      }
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('does not inherit ambient secrets and awaits worker exit on scope close', async () => {
    vi.stubEnv('PO_WORKER_TEST_SECRET', 'private');
    const exit = vi.fn();
    try {
      const message = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const threads = yield* WorkerThreads;
            let resolve!: (value: unknown) => void;
            let reject!: (error: Error) => void;
            const promise = new Promise<unknown>((success, failure) => {
              resolve = success;
              reject = failure;
            });
            const worker = yield* threads.start({
              module: new URL('./fixtures/hostWorker.mjs', parent),
              workerData: 42,
              onMessage: resolve,
              onError: reject,
              onExit: exit,
            });
            worker.postMessage('ping');
            return yield* Effect.promise(() => promise);
          }),
        ).pipe(Effect.provide(platform)),
      );
      expect(message).toEqual([42, 'ping', null]);
      expect(exit).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('loads skills through the host-owned worker with isolation and module admission', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'po-skill-worker-'));
    const modulePath = path.join(tempRoot, 'skills.mjs');
    await writeFile(
      modulePath,
      "export function loadSkills(options) { return { skills: [], diagnostics: [{ path: options.cwd, message: String(process.env.PO_WORKER_TEST_SECRET ?? 'isolated') }] }; }\n",
    );
    vi.stubEnv('PO_WORKER_TEST_SECRET', 'private');
    try {
      const moduleUrl = pathToFileURL(modulePath).href;
      const threads = await Effect.runPromise(Effect.provide(WorkerThreads, platform));
      const result = await threads.loadSkills!({
        moduleUrl,
        loadOptions: { cwd: tempRoot, agentDir: tempRoot, skillPaths: [], includeDefaults: false },
      });
      expect(result).toEqual({
        ok: true,
        result: { skills: [], diagnostics: [{ path: tempRoot, message: 'isolated' }] },
      });

      await expect(
        threads.loadSkills!({
          moduleUrl: 'data:text/javascript,export const loadSkills=()=>({skills:[],diagnostics:[]})',
          loadOptions: { cwd: tempRoot, agentDir: tempRoot, skillPaths: [], includeDefaults: false },
        }),
      ).rejects.toThrow('Expected a local file URL');
    } finally {
      vi.unstubAllEnvs();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('binds workerThreads on createNodePlatform and preserves admitModule', async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'po-platform-worker-'));
    const modulePath = path.join(tempRoot, 'skills.mjs');
    await writeFile(modulePath, 'export function loadSkills() { return { skills: [], diagnostics: [] }; }\n');
    try {
      const moduleUrl = pathToFileURL(modulePath).href;
      const admitted = createNodePlatform();
      const result = await admitted.workerThreads.loadSkills!({
        moduleUrl,
        loadOptions: { cwd: tempRoot, agentDir: tempRoot, skillPaths: [], includeDefaults: false },
      });
      expect(result).toEqual({ ok: true, result: { skills: [], diagnostics: [] } });

      const denied = createNodePlatform({ admitModule: () => false });
      await expect(
        denied.workerThreads.loadSkills!({
          moduleUrl,
          loadOptions: { cwd: tempRoot, agentDir: tempRoot, skillPaths: [], includeDefaults: false },
        }),
      ).rejects.toThrow(/not admitted/);
      const startError = await Effect.runPromise(
        Effect.flip(
          Effect.scoped(
            denied.workerThreads.start({
              module: new URL('./fixtures/hostWorker.mjs', parent),
              onMessage: () => {},
              onError: () => {},
              onExit: () => {},
            }),
          ),
        ),
      );
      expect(String(startError.cause)).toMatch(/not admitted/);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('starts the host-owned shell title worker without eval and exits cleanly on dispose', async () => {
    const threads = await Effect.runPromise(Effect.provide(WorkerThreads, platform));
    const errors: Error[] = [];
    const exitCode = await new Promise<number>((resolve) => {
      const worker = threads.startShellTitle!({
        frames: ['⠋', '⠙'],
        intervalMs: 80,
        onError: (error) => errors.push(error),
        onExit: resolve,
      });
      worker.unref();
      worker.postMessage({ action: 'set', title: 'po-test' });
      worker.postMessage({ action: 'start', title: 'po-test' });
      worker.postMessage({ action: 'stop', title: 'po-test' });
      worker.postMessage({ action: 'dispose', title: 'po-test' });
    });
    expect(errors).toEqual([]);
    expect(exitCode).toBe(0);
  });
  it('matches native metrics and disables sampling on release', async () => {
    const metrics = await Effect.runPromise(Effect.provide(RuntimeMetrics, platform));
    expect(metrics.heapStats!().heapSizeLimit).toBe(getHeapStatistics().heap_size_limit);
    expect(Object.keys(metrics.memoryUsage!())).toEqual(Object.keys(process.memoryUsage()));
    expect(metrics.heapStats!().largeObjectBytes).toEqual(expect.any(Number));
    expect(metrics.cpuUsage!().user).toBeLessThanOrEqual(process.cpuUsage().user);
    expect(metrics.activeResources!()).toEqual(process.getActiveResourcesInfo());
    expect(metrics.listenerCount!()).toBe(
      process.eventNames().reduce<number>((n, event) => n + process.listenerCount(event), 0),
    );
    const previous = metrics.eventLoopUtilization!();
    const current = metrics.eventLoopUtilization!();
    expect(metrics.eventLoopUtilization!(current, previous)).toEqual(
      performance.eventLoopUtilization(current, previous),
    );
    const disconnect = vi.spyOn(PerformanceObserver.prototype, 'disconnect');
    try {
      await Effect.runPromise(Effect.scoped(metrics.observeGc!(vi.fn())));
      expect(disconnect).toHaveBeenCalledOnce();
    } finally {
      disconnect.mockRestore();
    }
    const disable = await Effect.runPromise(
      Effect.scoped(
        Effect.map(metrics.eventLoopDelay!(5), (histogram) =>
          vi.spyOn(histogram as ReturnType<typeof import('node:perf_hooks').monitorEventLoopDelay>, 'disable'),
        ),
      ),
    );
    expect(disable).toHaveBeenCalledOnce();
  });

  it('maps observeGc kinds while retaining major boolean semantics', async () => {
    let callback: ((list: { getEntries(): unknown[] }) => void) | undefined;
    const disconnect = vi.fn();
    const observe = vi.fn();
    vi.resetModules();
    vi.doMock('node:perf_hooks', async () => {
      const actual = await vi.importActual<typeof import('node:perf_hooks')>('node:perf_hooks');
      return {
        ...actual,
        PerformanceObserver: class {
          constructor(cb: (list: { getEntries(): unknown[] }) => void) {
            callback = cb;
          }
          observe = observe;
          disconnect = disconnect;
        },
      };
    });
    try {
      const { nodeRuntimeMetrics } = await import('../src/services/nodeRuntimeMetrics');
      const entries: Array<{ duration: number; major: boolean; kind?: string }> = [];
      await Effect.runPromise(
        Effect.scoped(
          Effect.tap(
            nodeRuntimeMetrics.observeGc!((entry) => entries.push(entry)),
            () =>
              Effect.sync(() => {
                callback?.({
                  getEntries: () => [
                    { duration: 1, detail: { kind: constants.NODE_PERFORMANCE_GC_MAJOR } },
                    { duration: 2, detail: { kind: constants.NODE_PERFORMANCE_GC_MINOR } },
                    { duration: 3, detail: { kind: constants.NODE_PERFORMANCE_GC_INCREMENTAL } },
                    { duration: 4, detail: { kind: constants.NODE_PERFORMANCE_GC_WEAKCB } },
                    { duration: 5, detail: { kind: 999 } },
                    { duration: 6 },
                  ],
                });
              }),
          ),
        ),
      );
      expect(observe).toHaveBeenCalledWith({ entryTypes: ['gc'] });
      expect(disconnect).toHaveBeenCalledOnce();
      expect(entries).toEqual([
        { duration: 1, major: true, kind: 'major' },
        { duration: 2, major: false, kind: 'minor' },
        { duration: 3, major: false, kind: 'incremental' },
        { duration: 4, major: false, kind: 'weakcb' },
        { duration: 5, major: false },
        { duration: 6, major: false },
      ]);
    } finally {
      vi.doUnmock('node:perf_hooks');
      vi.resetModules();
    }
  });

  it('forwards terminal output and respects an aborted prompt', async () => {
    const terminal = await Effect.runPromise(Effect.provide(HostTerminal, platform));
    const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      terminal.writeStderr!('hello');
      expect(write).toHaveBeenCalledWith('hello');
    } finally {
      write.mockRestore();
    }
    await expect(terminal.promptLine!('?', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('pins GET to the supplied IP without redirects and releases the listening port', async () => {
    const network = await Effect.runPromise(Effect.provide(HostNetwork, platform));
    const host = '127.0.0.1';
    const pinned = { address: host, family: 4 } as const;
    expect(await network.resolveDns!(host)).toEqual(await lookup(host, { all: true }));
    await expect(network.resolvePublic4!('example.com', AbortSignal.abort())).rejects.toThrow();
    const { port } = await Effect.runPromise(
      Effect.scoped(
        Effect.tap(
          network.createHttpServer!({
            host,
            port: 0,
            handle: async (request) => new Response(request.url, { status: 302, headers: { location: '/other' } }),
          }),
          ({ port }) =>
            Effect.promise(async () => {
              expect(await network.isLoopbackPortFree!(port)).toBe(false);
              const target = 'http://not-resolvable.invalid:' + port + '/path';
              const response = await network.pinnedFetch!(target, pinned);
              expect(response.status).toBe(302);
              expect(await response.text()).toBe(target);
              await expect(network.pinnedFetch!('http://127.0.0.2:' + port, pinned)).rejects.toThrow(/pinned/);
            }),
        ),
      ),
    );
    expect(await network.isLoopbackPortFree!(port)).toBe(true);
  });

  it('closes native socket and HTTP/2 sessions with their scopes', async () => {
    const host = '127.0.0.1';
    const network = await Effect.runPromise(Effect.provide(HostNetwork, platform));
    const socketServer = net.createServer((socket) => socket.pipe(socket));
    const httpServer = http2.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.end(req.url);
    });
    for (const server of [socketServer, httpServer]) {
      server.listen(0, host);
      await once(server, 'listening');
      try {
        const { port } = server.address() as net.AddressInfo;
        if (server === socketServer) {
          await Effect.runPromise(
            Effect.scoped(
              Effect.flatMap(network.connectSocket!(host, port), (socket) =>
                Effect.promise(async () => {
                  await socket.write(Buffer.from('hello'));
                  expect((await socket.incoming[Symbol.asyncIterator]().next()).value.toString()).toBe('hello');
                }),
              ),
            ),
          );
        } else {
          const origin = 'http://' + host + ':' + port;
          await Effect.runPromise(
            Effect.scoped(
              Effect.flatMap(network.http2Connect!(origin), (client) =>
                Effect.promise(async () => {
                  const res = await client.request(new Request(origin + '/hello?test=1'));
                  expect(await res.text()).toBe('/hello?test=1');
                }),
              ),
            ),
          );
        }
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  it('opens only inherited fd 4 read-only for the Desktop frame pipe and cleans up once', async () => {
    const network = await Effect.runPromise(Effect.provide(HostNetwork, platform));
    const chunks: Uint8Array[] = [];
    const onClose = vi.fn();
    const socket = new PassThrough();
    const destroy = vi.spyOn(socket, 'destroy');
    const spy = vi.spyOn(net, 'Socket').mockImplementation(function () {
      return socket as never;
    } as never);
    try {
      const handle = network.openDesktopFramePipe!({
        onData: (chunk) => chunks.push(chunk),
        onClose,
      });
      expect(spy).toHaveBeenCalledWith({ fd: 4, readable: true, writable: false });
      const payload = Buffer.from([1, 2, 3]);
      socket.emit('data', payload);
      expect(chunks).toEqual([payload]);
      socket.emit('error', new Error('broken pipe'));
      socket.emit('close');
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(destroy).toHaveBeenCalledTimes(1);
      handle.close();
      expect(destroy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
      destroy.mockRestore();
    }
  });

  it('destroys the Desktop frame pipe on explicit close without invoking onClose', async () => {
    const network = await Effect.runPromise(Effect.provide(HostNetwork, platform));
    const onClose = vi.fn();
    const socket = new PassThrough();
    const destroy = vi.spyOn(socket, 'destroy');
    const spy = vi.spyOn(net, 'Socket').mockImplementation(function () {
      return socket as never;
    } as never);
    try {
      const handle = network.openDesktopFramePipe!({ onData: () => {}, onClose });
      handle.close();
      socket.emit('close');
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
      destroy.mockRestore();
    }
  });
});

it.each(['', '\x03'])('aborts an incomplete approval on SSH EOF or Ctrl+C (%j)', async (interrupt) => {
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  const stdout = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
  const io = createNodeTerminal({ stdin, stdout, stderr: stdout });
  const answer = io.promptLine!('[a]pprove / [D]eny');
  stdin.end('a' + interrupt);
  await expect(answer).rejects.toMatchObject({ name: 'AbortError' });
});

describe('spawnExtendedProcess', () => {
  const waitClose = (proc: {
    once(event: 'close', listener: (code: number | null, signal: string | null) => void): unknown;
  }) =>
    new Promise<[number | null, string | null]>((resolve) => {
      proc.once('close', (code, signal) => resolve([code, signal]));
    });
  const waitSpawn = (proc: { once(event: 'spawn', listener: () => void): unknown }) =>
    new Promise<void>((resolve) => {
      proc.once('spawn', () => resolve());
    });

  it('binds spawnExtendedProcess on both HostRuntime and createNodePlatform', async () => {
    const runtime = await Effect.runPromise(Effect.provide(HostRuntime, platform));
    const nodePlatform = createNodePlatform();
    expect(typeof runtime.spawnExtendedProcess).toBe('function');
    expect(nodePlatform.spawnExtendedProcess).toBe(runtime.spawnExtendedProcess);
  });

  it('rejects missing or invalid env synchronously before spawning', async () => {
    const runtime = await Effect.runPromise(Effect.provide(HostRuntime, platform));
    const spawnExt = runtime.spawnExtendedProcess!;
    const marker = path.join(await mkdtemp(path.join(os.tmpdir(), 'po-spawn-ext-')), 'ran');
    try {
      for (const badOptions of [
        undefined,
        null,
        {},
        { env: undefined },
        { env: null },
        { env: ['A=1'] },
        { env: 'A=1' },
      ]) {
        expect(() =>
          spawnExt(
            process.execPath,
            ['-e', "require('node:fs').writeFileSync(process.argv[1], 'x')", marker],
            badOptions as never,
          ),
        ).toThrow(TypeError);
      }
      await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(path.dirname(marker), { recursive: true, force: true });
    }
  });

  it('uses explicit complete env without leaking ambient env or NODE_V8_COVERAGE, and runs without a shell', async () => {
    const runtime = await Effect.runPromise(Effect.provide(HostRuntime, platform));
    const spawnExt = runtime.spawnExtendedProcess!;
    const prevSecret = process.env.PO_TEST_AMBIENT_SECRET;
    const prevCov = process.env.NODE_V8_COVERAGE;
    process.env.PO_TEST_AMBIENT_SECRET = 'must-not-leak';
    process.env.NODE_V8_COVERAGE = path.join(os.tmpdir(), 'po-test-cov-nonexistent');
    try {
      const cwd = await mkdtemp(path.join(os.tmpdir(), 'po-spawn-cwd-'));
      try {
        const child = spawnExt(
          process.execPath,
          [
            '-e',
            'process.stdout.write(JSON.stringify({ argv: process.argv.slice(1), cwd: process.cwd(), env: process.env }))',
            'é & $HOME',
          ],
          { cwd, env: { EXPLICIT_KEY: 'explicit-value' } },
        );
        expect(child.stdin).toBeNull();
        expect(child.stdout).not.toBeNull();
        expect(child.stderr).not.toBeNull();
        let stdout = '';
        child.stdout!.on('data', (chunk) => {
          stdout += Buffer.from(chunk).toString('utf8');
        });
        const [code] = await waitClose(child);
        expect(code).toBe(0);
        const parsed = JSON.parse(stdout) as { argv: string[]; cwd: string; env: Record<string, string> };
        expect(parsed.argv).toEqual(['é & $HOME']);
        expect(realpathSync(parsed.cwd)).toBe(realpathSync(cwd));
        expect(parsed.env.EXPLICIT_KEY).toBe('explicit-value');
        expect(parsed.env.PO_TEST_AMBIENT_SECRET).toBeUndefined();
        expect(parsed.env.NODE_V8_COVERAGE).toBeUndefined();

        const explicitCov = spawnExt(
          process.execPath,
          ['-e', 'process.stdout.write(process.env.NODE_V8_COVERAGE ?? "")'],
          { env: { NODE_V8_COVERAGE: '/explicit/cov' } },
        );
        let covOut = '';
        explicitCov.stdout!.on('data', (chunk) => {
          covOut += Buffer.from(chunk).toString('utf8');
        });
        const [covCode] = await waitClose(explicitCov);
        expect(covCode).toBe(0);
        expect(covOut).toBe('/explicit/cov');
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    } finally {
      if (prevSecret === undefined) delete process.env.PO_TEST_AMBIENT_SECRET;
      else process.env.PO_TEST_AMBIENT_SECRET = prevSecret;
      if (prevCov === undefined) delete process.env.NODE_V8_COVERAGE;
      else process.env.NODE_V8_COVERAGE = prevCov;
    }
  });

  it('supports piped stdin/stdout/stderr and listener cleanup on normal exit', async () => {
    const runtime = await Effect.runPromise(Effect.provide(HostRuntime, platform));
    const spawnExt = runtime.spawnExtendedProcess!;
    const ac = new AbortController();
    const child = spawnExt(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], {
      env: {},
      stdio: ['pipe', 'pipe', 'pipe'],
      signal: ac.signal,
    });
    expect(getEventListeners(ac.signal, 'abort').length).toBe(1);
    let stdout = '';
    child.stdout!.on('data', (chunk) => {
      stdout += Buffer.from(chunk).toString('utf8');
    });
    child.stdin!.write('hello-stdio');
    child.stdin!.end();
    const [code] = await waitClose(child);
    expect(code).toBe(0);
    expect(stdout).toBe('hello-stdio');
    expect(getEventListeners(ac.signal, 'abort').length).toBe(0);
  });

  it('cancels on abort signal, preserves AbortError semantics, and cleans up listeners', async () => {
    const runtime = await Effect.runPromise(Effect.provide(HostRuntime, platform));
    const spawnExt = runtime.spawnExtendedProcess!;
    // Mid-flight cancellation
    const ac = new AbortController();
    const reason = new Error('cancelled by test');
    const child = spawnExt(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      env: {},
      signal: ac.signal,
    });
    expect(getEventListeners(ac.signal, 'abort').length).toBe(1);
    const errors: Error[] = [];
    child.on('error', (error) => errors.push(error));
    const closePromise = waitClose(child);
    await waitSpawn(child);
    ac.abort(reason);
    const [code, signal] = await closePromise;
    expect(code).toBeNull();
    expect(signal).toBe('SIGTERM');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ name: 'AbortError', code: 'ABORT_ERR', cause: reason });
    expect(getEventListeners(ac.signal, 'abort').length).toBe(0);

    // Already-aborted signal does not execute child script
    const marker = path.join(await mkdtemp(path.join(os.tmpdir(), 'po-spawn-aborted-')), 'ran');
    try {
      const preAborted = new AbortController();
      preAborted.abort(reason);
      const abortedChild = spawnExt(
        process.execPath,
        ['-e', "require('node:fs').writeFileSync(process.argv[1], 'x')", marker],
        { env: {}, signal: preAborted.signal },
      );
      const preErrors: Error[] = [];
      abortedChild.on('error', (error) => preErrors.push(error));
      await waitClose(abortedChild);
      expect(preErrors[0]).toMatchObject({ name: 'AbortError', code: 'ABORT_ERR', cause: reason });
      expect(getEventListeners(preAborted.signal, 'abort').length).toBe(0);
      await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await rm(path.dirname(marker), { recursive: true, force: true });
    }

    // Spawn ENOENT still removes abort listener (no Node listener leak)
    const missingAc = new AbortController();
    const missing = spawnExt('/nonexistent-po-spawn-extended-binary', [], {
      env: {},
      signal: missingAc.signal,
    });
    const missingErrors: Error[] = [];
    missing.on('error', (error) => missingErrors.push(error));
    await waitClose(missing);
    expect(missingErrors[0]).toMatchObject({ code: 'ENOENT' });
    expect(getEventListeners(missingAc.signal, 'abort').length).toBe(0);
  });
});
