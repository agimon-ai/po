import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import workers, { type WorkerOptions } from 'node:worker_threads';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Installs through a local registry stub reached only through a local proxy.
 *
 * The registry is addressed as `registry.test`, a name that never resolves,
 * and the proxy forwards every request for it to the stub. An install that
 * succeeds therefore went through the proxy; the proxy log shows which
 * requests it carried.
 */

const SERVICE_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../src/services/runtimePackages/index.ts',
);
const REGISTRY_HOST = 'registry.test';
/**
 * upm reads the registry on the main thread until a resolve meets four package
 * names; only then does it start worker threads. Six names make the workers run.
 */
const PACKAGE_NAMES = ['demo-a', 'demo-b', 'demo-c', 'demo-d', 'demo-e', 'demo-f'];
const PACKAGE_NAME = PACKAGE_NAMES[0]!;
const PACKAGE_VERSION = '1.0.0';
const PUBLISHED = '2020-01-01T00:00:00.000Z';
const INSTALL_TIMEOUT_MS = 60_000;

interface Fixture {
  root: string;
  registryUrl: string;
  proxyUrl: string;
  /** Request targets the proxy carried: `CONNECT host:port` or an absolute URL. */
  proxied: string[];
  close(): Promise<void>;
}

interface Tarball {
  bytes: Buffer;
  integrity: string;
}

function packTarball(root: string, name: string): Tarball {
  const source = path.join(root, 'tarball-source', name);
  fs.mkdirSync(path.join(source, 'package'), { recursive: true });
  fs.writeFileSync(
    path.join(source, 'package', 'package.json'),
    JSON.stringify({ name, version: PACKAGE_VERSION, main: 'index.js' }),
  );
  fs.writeFileSync(path.join(source, 'package', 'index.js'), 'module.exports = 1;\n');
  const archive = path.join(root, `${name}.tgz`);
  fs.mkdirSync(path.dirname(archive), { recursive: true });
  execFileSync('tar', ['-czf', archive, '-C', source, 'package']);
  const bytes = fs.readFileSync(archive);
  return { bytes, integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}` };
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('server has no port');
  return address.port;
}

async function startFixture(): Promise<Fixture> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runtime-packages-'));
  const tarballs = new Map(PACKAGE_NAMES.map((name) => [name, packTarball(root, name)]));
  const proxied: string[] = [];

  let registryUrl = '';
  const registry = http.createServer((request, response) => {
    const [name = '', separator, file] = new URL(request.url ?? '/', 'http://stub').pathname.slice(1).split('/');
    const tarball = tarballs.get(name);
    if (tarball && separator === undefined) {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          name,
          'dist-tags': { latest: PACKAGE_VERSION },
          modified: PUBLISHED,
          time: { created: PUBLISHED, modified: PUBLISHED, [PACKAGE_VERSION]: PUBLISHED },
          versions: {
            [PACKAGE_VERSION]: {
              name,
              version: PACKAGE_VERSION,
              main: 'index.js',
              dist: { tarball: `${registryUrl}${name}/-/${name}-${PACKAGE_VERSION}.tgz`, integrity: tarball.integrity },
            },
          },
        }),
      );
      return;
    }
    if (tarball && separator === '-' && file?.endsWith('.tgz')) {
      response.setHeader('content-type', 'application/octet-stream');
      response.end(tarball.bytes);
      return;
    }
    response.statusCode = 404;
    response.end('{}');
  });
  const registryPort = await listen(registry);
  registryUrl = `http://${REGISTRY_HOST}:${registryPort}/`;

  const sockets = new Set<net.Socket>();
  const proxy = http.createServer((request, response) => {
    // Absolute-form request: forward it to the stub whatever host it names.
    proxied.push(request.url ?? '');
    const target = new URL(request.url ?? '/');
    const upstream = http.request(
      {
        host: '127.0.0.1',
        port: registryPort,
        method: request.method,
        path: `${target.pathname}${target.search}`,
        headers: request.headers,
      },
      (reply) => {
        response.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(response);
      },
    );
    upstream.on('error', () => response.destroy());
    request.pipe(upstream);
  });
  proxy.on('connect', (request: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    // Tunnel: whatever host the client names, connect it to the stub.
    proxied.push(`CONNECT ${request.url ?? ''}`);
    const upstream = net.connect(registryPort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.on('close', () => sockets.delete(socket));
    }
  });
  const proxyPort = await listen(proxy);

  return {
    root,
    registryUrl,
    proxyUrl: `http://127.0.0.1:${proxyPort}`,
    proxied,
    async close() {
      for (const socket of sockets) socket.destroy();
      registry.closeAllConnections();
      proxy.closeAllConnections();
      await Promise.all([
        new Promise<void>((resolve, reject) => registry.close((error) => (error ? reject(error) : resolve()))),
        new Promise<void>((resolve, reject) => proxy.close((error) => (error ? reject(error) : resolve()))),
      ]);
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

/** A runtime project declaring the stub package, with its own Po home. */
function project(fixture: Fixture, name: string): { dir: string; poHome: string } {
  const dir = path.join(fixture.root, name, 'runtime');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'po-runtime',
      private: true,
      dependencies: Object.fromEntries(PACKAGE_NAMES.map((name) => [name, `^${PACKAGE_VERSION}`])),
    }),
  );
  return { dir, poHome: path.join(fixture.root, name, 'home') };
}

/** Registry and proxy settings, isolated from the developer's own npm config. */
function registryEnvironment(fixture: Fixture): Record<string, string> {
  const emptyConfig = path.join(fixture.root, 'empty.npmrc');
  fs.writeFileSync(emptyConfig, '');
  return {
    HTTP_PROXY: fixture.proxyUrl,
    HTTPS_PROXY: fixture.proxyUrl,
    NO_PROXY: '',
    npm_config_registry: fixture.registryUrl,
    npm_config_userconfig: emptyConfig,
    npm_config_globalconfig: emptyConfig,
  };
}

function installedVersions(dir: string): Array<string | undefined> {
  return PACKAGE_NAMES.map((name) => {
    const manifest = path.join(dir, 'node_modules', name, 'package.json');
    return fs.existsSync(manifest)
      ? (JSON.parse(fs.readFileSync(manifest, 'utf8')) as { version: string }).version
      : undefined;
  });
}

const ALL_INSTALLED = PACKAGE_NAMES.map(() => PACKAGE_VERSION);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function proxiedPackageRequests(fixture: Fixture): string[] {
  return fixture.proxied.filter((target) => target.includes(REGISTRY_HOST));
}

const UPM_ENTRY = createRequire(SERVICE_PATH).resolve('upm');
/** Registry worker threads the last child started; set by runChild. */
let childRegistryWorkers = 0;

/**
 * Runs a script in a fresh Node process with the fixture's registry and proxy settings.
 * The prelude counts runtime proxy calls and upm registry worker threads; `report(value)`
 * prints the result.
 */
async function runChild(
  fixture: Fixture,
  label: string,
  args: string[],
  environment: Record<string, string>,
  body: string[],
): Promise<Record<string, unknown>> {
  const script = path.join(fixture.root, `child-${label.replace(/\W+/g, '-')}.mjs`);
  fs.writeFileSync(
    script,
    [
      "import http from 'node:http';",
      "import workers from 'node:worker_threads';",
      'const setGlobalProxyFromEnv = http.setGlobalProxyFromEnv;',
      'let runtimeProxyCalls = 0;',
      'http.setGlobalProxyFromEnv = (...values) => { runtimeProxyCalls += 1; return setGlobalProxyFromEnv(...values); };',
      'const Worker = workers.Worker;',
      'let registryWorkers = 0;',
      'workers.Worker = class extends Worker { constructor(entry, options) { if (options?.workerData?.registry !== undefined) registryWorkers += 1; super(entry, options); } };',
      'const report = (value) => process.stdout.write(JSON.stringify({ ...value, runtimeProxyCalls, registryWorkersSeen: registryWorkers }));',
      ...body,
    ].join('\n'),
  );
  const childEnvironment: NodeJS.ProcessEnv = { ...process.env, ...registryEnvironment(fixture), NODE_OPTIONS: '' };
  delete childEnvironment.NODE_USE_ENV_PROXY;
  Object.assign(childEnvironment, environment);
  const output = await new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, [...args, script], { env: childEnvironment });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve(stdout) : reject(new Error(`child exited ${code}: ${stderr}`))));
  });
  const { registryWorkersSeen, ...result } = JSON.parse(output) as Record<string, unknown>;
  childRegistryWorkers = Number(registryWorkersSeen);
  return result;
}

const STARTUP_PROXY_CASES: Array<{ label: string; args: string[]; environment: Record<string, string> }> = [
  { label: 'NODE_USE_ENV_PROXY=1', args: [], environment: { NODE_USE_ENV_PROXY: '1' } },
  { label: '--use-env-proxy', args: ['--use-env-proxy'], environment: {} },
];

describe('runtime packages behind a proxy', () => {
  let fixture: Fixture;

  beforeAll(async () => {
    fixture = await startFixture();
  });

  afterAll(async () => {
    await fixture.close();
  });

  // Node only applies NODE_USE_ENV_PROXY and --use-env-proxy at process start, so this
  // mode runs in a child process; nothing in-process can switch it on afterwards.
  it.each(STARTUP_PROXY_CASES)(
    'routes installs through the proxy Node started with ($label), worker threads included',
    async ({ label, args, environment }) => {
      const target = project(fixture, `startup-${label.replace(/\W+/g, '-')}`);
      const before = proxiedPackageRequests(fixture).length;

      const result = await runChild(fixture, label, args, environment, [
        `const service = await import(${JSON.stringify(pathToFileURL(SERVICE_PATH).href)});`,
        'const mode = service.runtimeProxyMode(process.env);',
        `const { packages } = await service.installRuntimePackages({ ...${JSON.stringify(target)}, environment: process.env });`,
        'report({ mode, packages });',
      ]);

      expect(result).toEqual({ mode: 'startup', packages: PACKAGE_NAMES.length, runtimeProxyCalls: 0 });
      expect(childRegistryWorkers).toBeGreaterThan(0);
      expect(installedVersions(target.dir)).toEqual(ALL_INSTALLED);
      expect(proxiedPackageRequests(fixture).length).toBeGreaterThan(before);
    },
    INSTALL_TIMEOUT_MS,
  );

  // The reason for the fallback's resolvePool: 0. A runtime proxy covers only the main
  // thread, so upm's registry workers try the registry directly and cannot reach it.
  it(
    'shows upm registry workers bypass a proxy installed at run time',
    async () => {
      const target = project(fixture, 'control');
      const before = proxiedPackageRequests(fixture).length;

      const result = await runChild(fixture, 'control', [], {}, [
        `const { install } = await import(${JSON.stringify(pathToFileURL(UPM_ENTRY).href)});`,
        'http.setGlobalProxyFromEnv();',
        `const failure = await install(${JSON.stringify({ dir: target.dir, store: path.join(target.poHome, 'store') })}).then(() => undefined, (error) => error.code);`,
        'report({ failure });',
      ]);

      expect(result).toEqual({ failure: 'ENETWORK', runtimeProxyCalls: 1 });
      expect(childRegistryWorkers).toBeGreaterThan(0);
      expect(installedVersions(target.dir)).toEqual(PACKAGE_NAMES.map(() => undefined));
      expect(proxiedPackageRequests(fixture).slice(before)).toEqual([]);
    },
    INSTALL_TIMEOUT_MS,
  );

  it(
    'falls back to a runtime proxy on the main thread when Node started without one',
    async () => {
      vi.resetModules();
      const restores: Array<() => void> = [];
      const setGlobalProxyFromEnv = http.setGlobalProxyFromEnv.bind(http);
      const spy = vi.spyOn(http, 'setGlobalProxyFromEnv').mockImplementation((proxyEnv) => {
        const restore = setGlobalProxyFromEnv(proxyEnv);
        restores.push(restore);
        return restore;
      });
      const OriginalWorker = workers.Worker;
      let registryWorkers = 0;
      workers.Worker = class extends OriginalWorker {
        constructor(entry: string | URL, options?: WorkerOptions) {
          if (isRecord(options?.workerData) && options.workerData.registry !== undefined) registryWorkers += 1;
          super(entry, options);
        }
      };
      vi.stubEnv('NODE_USE_ENV_PROXY', undefined);
      for (const [name, value] of Object.entries(registryEnvironment(fixture))) vi.stubEnv(name, value);
      try {
        const service = await import('../src/services/runtimePackages');
        const target = project(fixture, 'runtime');
        const before = proxiedPackageRequests(fixture).length;

        expect(service.runtimeProxyMode(process.env)).toBe('runtime');
        await expect(service.installRuntimePackages({ ...target, environment: process.env })).resolves.toMatchObject({
          packages: PACKAGE_NAMES.length,
        });
        expect(installedVersions(target.dir)).toEqual(ALL_INSTALLED);
        const carried = proxiedPackageRequests(fixture).slice(before);
        expect(carried.length).toBeGreaterThan(0);
        expect(registryWorkers).toBe(0);

        // A fresh home shows resolve's registry documents land in <po home>/store too.
        const fresh = project(fixture, 'resolve');
        await expect(service.resolveNewest(PACKAGE_NAME, { ...fresh, environment: process.env })).resolves.toBe(
          PACKAGE_VERSION,
        );
        expect(fs.existsSync(path.join(fresh.poHome, 'store', 'metadata'))).toBe(true);
        expect(spy).toHaveBeenCalledOnce();

        await expect(service.pruneRuntimePackages(target)).resolves.toMatchObject({
          content: expect.objectContaining({ files: expect.any(Number) }),
        });
      } finally {
        workers.Worker = OriginalWorker;
        for (const restore of restores) restore();
        spy.mockRestore();
        vi.unstubAllEnvs();
      }
    },
    INSTALL_TIMEOUT_MS,
  );

  it(
    'warns and reaches no registry when this Node cannot install a runtime proxy',
    async () => {
      vi.resetModules();
      const descriptor = Object.getOwnPropertyDescriptor(http, 'setGlobalProxyFromEnv');
      Object.defineProperty(http, 'setGlobalProxyFromEnv', { configurable: true, writable: true, value: undefined });
      vi.stubEnv('NODE_USE_ENV_PROXY', undefined);
      for (const [name, value] of Object.entries(registryEnvironment(fixture))) vi.stubEnv(name, value);
      try {
        const service = await import('../src/services/runtimePackages');
        const warnings: string[] = [];
        const before = proxiedPackageRequests(fixture).length;

        // Without a proxy, registry.test does not resolve: the stub is out of reach.
        await expect(
          service.resolveNewest(PACKAGE_NAME, {
            ...project(fixture, 'no-proxy-api'),
            environment: process.env,
            log: (message, level) => {
              if (level === 'warn') warnings.push(message);
            },
          }),
        ).rejects.toMatchObject({ code: 'ENETWORK' });
        expect(warnings).toContain(
          'this Node.js has no http.setGlobalProxyFromEnv; start it with NODE_USE_ENV_PROXY=1',
        );
        expect(proxiedPackageRequests(fixture).slice(before)).toEqual([]);
      } finally {
        if (descriptor) Object.defineProperty(http, 'setGlobalProxyFromEnv', descriptor);
        vi.unstubAllEnvs();
      }
    },
    INSTALL_TIMEOUT_MS,
  );

  it('reports no proxy when no proxy variable is set', async () => {
    vi.resetModules();
    for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NODE_USE_ENV_PROXY']) {
      vi.stubEnv(name, undefined);
    }
    try {
      const service = await import('../src/services/runtimePackages');
      expect(service.runtimeProxyMode(process.env)).toBe('none');
      expect(service.runtimeStoreDirectory('/home/.po')).toBe(path.join('/home/.po', 'store'));
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

/**
 * A workspace's own `.npmrc` routes a scope to a private registry and carries its token;
 * the shared runtime has no `.npmrc` of its own. The stub answers only an authorized
 * request, as a private registry does, so an install that succeeds read both settings.
 */
describe('runtime packages from a workspace .npmrc', () => {
  const SCOPED_NAME = '@ws/layer';
  const TOKEN = 'ws-token';
  let root: string;
  let server: http.Server;
  let workspaceNpmrc: string;
  let authorized = 0;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runtime-npmrc-'));
    const tarball = packTarball(root, SCOPED_NAME);
    let base = '';
    server = http.createServer((request, response) => {
      const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://stub').pathname);
      if (request.headers.authorization !== `Bearer ${TOKEN}`) {
        response.statusCode = 404;
        response.end('{}');
        return;
      }
      authorized += 1;
      if (pathname === `/private/${SCOPED_NAME}`) {
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({
            name: SCOPED_NAME,
            'dist-tags': { latest: PACKAGE_VERSION },
            modified: PUBLISHED,
            time: { created: PUBLISHED, modified: PUBLISHED, [PACKAGE_VERSION]: PUBLISHED },
            versions: {
              [PACKAGE_VERSION]: {
                name: SCOPED_NAME,
                version: PACKAGE_VERSION,
                main: 'index.js',
                dist: { tarball: `${base}${SCOPED_NAME}/-/layer-${PACKAGE_VERSION}.tgz`, integrity: tarball.integrity },
              },
            },
          }),
        );
        return;
      }
      if (pathname === `/private/${SCOPED_NAME}/-/layer-${PACKAGE_VERSION}.tgz`) {
        response.setHeader('content-type', 'application/octet-stream');
        response.end(tarball.bytes);
        return;
      }
      response.statusCode = 404;
      response.end('{}');
    });
    const port = await listen(server);
    base = `http://127.0.0.1:${port}/private/`;
    workspaceNpmrc = path.join(root, 'workspace', '.npmrc');
    fs.mkdirSync(path.dirname(workspaceNpmrc), { recursive: true });
    fs.writeFileSync(workspaceNpmrc, `@ws:registry=${base}\n//127.0.0.1:${port}/private/:_authToken=${TOKEN}\n`);
    const emptyConfig = path.join(root, 'empty.npmrc');
    fs.writeFileSync(emptyConfig, '');
    for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NODE_USE_ENV_PROXY']) {
      vi.stubEnv(name, undefined);
    }
    // The default registry is the stub's root, so a scope with no route never leaves this host.
    vi.stubEnv('npm_config_registry', `http://127.0.0.1:${port}/`);
    vi.stubEnv('npm_config_userconfig', emptyConfig);
    vi.stubEnv('npm_config_globalconfig', emptyConfig);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    fs.rmSync(root, { recursive: true, force: true });
  });

  function scopedProject(name: string): { dir: string; poHome: string } {
    const dir = path.join(root, name, 'runtime');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'po-runtime', private: true, dependencies: { [SCOPED_NAME]: `^${PACKAGE_VERSION}` } }),
    );
    return { dir, poHome: path.join(root, name, 'home') };
  }

  it(
    'installs and resolves a scoped package with the registry and token the workspace .npmrc names',
    async () => {
      vi.resetModules();
      const service = await import('../src/services/runtimePackages');
      const target = scopedProject('installed');

      await expect(service.installRuntimePackages({ ...target, npmrcFiles: [workspaceNpmrc] })).resolves.toMatchObject({
        packages: 1,
      });
      expect(fs.existsSync(path.join(target.dir, 'node_modules', SCOPED_NAME, 'package.json'))).toBe(true);
      await expect(
        service.resolveNewest(SCOPED_NAME, { ...scopedProject('resolved'), npmrcFiles: [workspaceNpmrc] }),
      ).resolves.toBe(PACKAGE_VERSION);
    },
    INSTALL_TIMEOUT_MS,
  );

  it(
    'sends the scope to the default registry without the workspace .npmrc, and reads a missing file as empty',
    async () => {
      vi.resetModules();
      const service = await import('../src/services/runtimePackages');
      const before = authorized;

      await expect(service.installRuntimePackages(scopedProject('no-npmrc'))).rejects.toMatchObject({ code: 'E404' });
      await expect(
        service.installRuntimePackages({
          ...scopedProject('missing-npmrc'),
          npmrcFiles: [path.join(root, 'absent', '.npmrc')],
        }),
      ).rejects.toMatchObject({ code: 'E404' });
      expect(authorized).toBe(before);
    },
    INSTALL_TIMEOUT_MS,
  );
});
describe('published upm resolver compatibility', () => {
  const resolverUrl = pathToFileURL(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist/vendor/upm/resolver.mjs'),
  ).href;
  const invalidPeer = '>=3.16.0 || >=4.0.0-';

  async function resolvePeer(name: string, version: string, peer = invalidPeer) {
    const resolver: typeof import('upm/resolver') = await import(resolverUrl);
    const manifest = (name: string, version: string) => ({
      name,
      version,
      dist: { tarball: `https://registry.test/${name}.tgz`, integrity: 'sha512-fixture' },
    });
    const registry = {
      base: 'https://registry.test/',
      baseFor: () => 'https://registry.test/',
      pick: async (spec: import('upm/resolver').Spec) =>
        spec.name === name
          ? { ...manifest(name, version), peerDependencies: { 'react-native-reanimated': peer } }
          : manifest(spec.name, '4.0.0'),
    } as unknown as import('upm/resolver').Registry;
    return resolver.resolveTree({ dependencies: { [name]: version } }, { registry });
  }

  it('corrects only bottom-sheet 5.2.14 before strict peer spec parsing', async () => {
    const tree = await resolvePeer('@gorhom/bottom-sheet', '5.2.14');
    expect(tree.packages['@gorhom/bottom-sheet@5.2.14']?.peerDependencies).toEqual({
      'react-native-reanimated': '>=3.16.0 || >=4.0.0-0',
    });
    expect(tree.packages['react-native-reanimated@4.0.0']).toBeDefined();
  });

  it.each([
    ['unrelated-package', '5.2.14', invalidPeer],
    ['@gorhom/bottom-sheet', '5.2.13', invalidPeer],
    ['@gorhom/bottom-sheet', '5.2.14', '>=4.0.0- || broken range'],
  ])('does not accept unrelated invalid peer ranges (%s@%s)', async (name, version, peer) => {
    await expect(resolvePeer(name, version, peer)).rejects.toMatchObject({ code: 'EINVALIDSPEC' });
  });
});
