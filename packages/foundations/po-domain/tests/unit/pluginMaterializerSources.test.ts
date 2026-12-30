import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';

import {
  marketplaceSnapshotPath,
  type GitPluginSource,
  type NpmPluginSource,
  type PluginEntry,
} from '@agimon-ai/po-config/domains';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { materializePluginEntries } from '../../src/services/pluginMaterializer';
import { readPluginSettings, setPluginEnabled } from '../../src/services/pluginSettings';

const platform = createNodePlatform();
const path = platform.path;

const AGENT_PLUGIN_SCHEMA = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json';

/**
 * The default materializers, driven end to end.
 *
 * Git runs against a repository on disk rather than a remote, and npm installs
 * through upm from a registry stub on loopback, so both run the production code
 * without a network.
 */
describe('default plugin materializers', () => {
  let workspace: string;
  const testHost = () => ({
    fs: platform.env(workspace),
    path,
    spawnExtendedProcess: platform.spawnExtendedProcess!,
    invocation: { runExit: Effect.runPromiseExit },
  });
  let poHome: string;
  const servers: http.Server[] = [];

  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'domain-plugin-sources-'));
    poHome = path.join(workspace, 'po-home');
    const emptyConfig = path.join(workspace, 'empty.npmrc');
    fs.writeFileSync(emptyConfig, '');
    // The Po home holds upm's store and reaches it through the admitted environment;
    // the developer's npm config and proxy stay out.
    vi.stubEnv('npm_config_userconfig', emptyConfig);
    vi.stubEnv('npm_config_globalconfig', emptyConfig);
    for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) vi.stubEnv(name, '');
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
    fs.rmSync(workspace, { recursive: true, force: true });
  });

  function git(args: string[], cwd: string): string {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'T',
        GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 'T',
        GIT_COMMITTER_EMAIL: 't@t',
      },
    }).trim();
  }

  function originRepository(manifestDirectory = '.'): { url: string; sha: string } {
    const origin = path.join(workspace, 'origin');
    fs.mkdirSync(path.join(origin, manifestDirectory), { recursive: true });
    fs.writeFileSync(
      path.join(origin, manifestDirectory, 'plugin.json'),
      JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA, name: 'plugin' }),
    );
    git(['init', '--initial-branch=main'], origin);
    git(['add', '-A'], origin);
    git(['commit', '-m', 'plugin'], origin);
    return { url: origin, sha: git(['rev-parse', 'HEAD'], origin) };
  }

  function entry(source: GitPluginSource | NpmPluginSource, name = 'plugin'): PluginEntry {
    return { name, directory: path.join(workspace, 'cache', name), source };
  }

  it('clones a git plugin and reads its manifest', async () => {
    const { url } = originRepository();

    const [installed] = await materializePluginEntries([entry({ type: 'git', url })], testHost());

    expect(installed?.skillDiscovery).toBe('direct-children');
    expect(fs.existsSync(path.join(workspace, 'cache', 'plugin', 'plugin.json'))).toBe(true);
    expect(fs.existsSync(path.join(workspace, 'cache', 'plugin', '.git'))).toBe(false);
  });

  it('checks out the requested ref and verifies a requested sha', async () => {
    const { url, sha } = originRepository();

    await expect(
      materializePluginEntries([entry({ type: 'git', url, ref: 'main' }, 'by-ref')], testHost()),
    ).resolves.toHaveLength(1);
    await expect(
      materializePluginEntries([entry({ type: 'git', url, sha }, 'by-sha')], testHost()),
    ).resolves.toHaveLength(1);
  });

  it('sparse-checks-out a repository-relative plugin directory', async () => {
    const { url } = originRepository(path.join('packages', 'plugin'));

    const [installed] = await materializePluginEntries(
      [entry({ type: 'git', url, path: 'packages/plugin' }, 'sparse')],
      testHost(),
    );

    expect(installed?.skillDiscovery).toBe('direct-children');
    expect(fs.existsSync(path.join(workspace, 'cache', 'sparse', 'plugin.json'))).toBe(true);
  });

  it('reports the failing git invocation rather than an empty cache', async () => {
    const missing = path.join(workspace, 'no-such-repository');

    await expect(materializePluginEntries([entry({ type: 'git', url: missing })], testHost())).rejects.toThrow(
      /Failed to install remote plugin plugin: git clone/u,
    );
    expect(fs.existsSync(path.join(workspace, 'cache', 'plugin'))).toBe(false);
  });

  it('refuses a repository-relative path that escapes the checkout', async () => {
    const missing = path.join(workspace, 'no-such-repository');

    await expect(
      materializePluginEntries([entry({ type: 'git', url: missing, path: '../../escape' }, 'escape')], testHost()),
    ).rejects.toThrow(/resolves outside/u);
  });

  /** A registry that serves one package, published long before the release-age cutoff. */
  async function stubRegistry(
    name: string,
    version: string,
  ): Promise<{ url: string; requests: string[]; bytes: Uint8Array; integrity: string }> {
    const source = path.join(workspace, 'tarball');
    fs.mkdirSync(path.join(source, 'package'), { recursive: true });
    fs.writeFileSync(path.join(source, 'package', 'package.json'), JSON.stringify({ name, version }));
    fs.writeFileSync(path.join(source, 'package', 'plugin.json'), JSON.stringify({ $schema: AGENT_PLUGIN_SCHEMA }));
    const archive = path.join(workspace, 'plugin.tgz');
    // Match npm's file paths without host-specific metadata or a root directory entry.
    execFileSync(
      'tar',
      // Owner 0 keeps ustar valid on hosts whose uid or gid exceeds its 7-digit octal field.
      [
        '--format=ustar',
        '--owner=0',
        '--group=0',
        '-czf',
        archive,
        '-C',
        source,
        'package/package.json',
        'package/plugin.json',
      ],
      { env: { ...process.env, COPYFILE_DISABLE: '1' } },
    );
    const bytes = fs.readFileSync(archive);
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    const published = '2020-01-01T00:00:00.000Z';
    const requests: string[] = [];
    let url = '';
    const server = http.createServer((request, response) => {
      const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://stub').pathname);
      requests.push(pathname);
      if (pathname === `/${name}`) {
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({
            name,
            'dist-tags': { latest: version },
            modified: published,
            time: { created: published, modified: published, [version]: published },
            versions: { [version]: { name, version, dist: { tarball: `${url}tarball.tgz`, integrity } } },
          }),
        );
        return;
      }
      if (pathname === '/tarball.tgz') {
        response.end(bytes);
        return;
      }
      response.statusCode = 404;
      response.end('{}');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const address = server.address();
    if (typeof address !== 'object' || address === null) throw new Error('stub registry has no port');
    url = `http://127.0.0.1:${String(address.port)}/`;
    return { url, requests, bytes, integrity };
  }

  it('installs an npm plugin with upm from the source registry, keeping the store in the Po home', async () => {
    const registry = await stubRegistry('@scope/plugin', '1.0.0');

    const [installed] = await materializePluginEntries(
      [entry({ type: 'npm', package: '@scope/plugin', version: '1.0.0', registry: registry.url }, 'npm')],
      { ...testHost(), environment: { PO_HOME: poHome } },
    );

    expect(installed?.skillDiscovery).toBe('direct-children');
    expect(fs.existsSync(path.join(workspace, 'cache', 'npm', 'plugin.json'))).toBe(true);
    expect(registry.requests).toContain('/@scope/plugin');
    expect(fs.existsSync(path.join(poHome, 'store'))).toBe(true);
    // The staging prefix goes with the workspace; only the cache entry remains.
    expect(fs.readdirSync(path.join(workspace, 'cache'))).toEqual(['npm']);
  });

  it('verifies pinned bytes before extraction and revalidates a cached copy without networking', async () => {
    const archive = await stubRegistry('@scope/plugin', '1.0.0');
    const source: NpmPluginSource = {
      type: 'npm',
      package: '@scope/plugin',
      version: '1.0.0',
      registry: 'https://plugins.example/registry',
      integrity: archive.integrity,
    };
    const fetchArchive = vi.fn(async () => new Response(new Uint8Array(archive.bytes)));
    const pinned = entry(source, 'pinned');
    const [installed] = await materializePluginEntries([pinned], { ...testHost(), fetch: fetchArchive });
    expect(installed?.skillDiscovery).toBe('direct-children');
    expect(fetchArchive).toHaveBeenCalledTimes(1);
    await materializePluginEntries([pinned], { ...testHost(), fetch: () => Promise.reject(new Error('offline')) });
    fs.writeFileSync(path.join(pinned.directory, 'plugin.json'), '{"changed":true}');
    await expect(materializePluginEntries([pinned], { ...testHost(), fetch: fetchArchive })).rejects.toThrow(
      /do not match release/,
    );
    expect(fetchArchive).toHaveBeenCalledTimes(1);
  });

  it('leaves no installation after wrong hash or wrong package identity', async () => {
    const archive = await stubRegistry('@scope/plugin', '1.0.0');
    const source: NpmPluginSource = {
      type: 'npm',
      package: '@scope/plugin',
      version: '1.0.0',
      registry: 'https://plugins.example/registry',
      integrity: archive.integrity,
    };
    await expect(
      materializePluginEntries([entry(source, 'tampered')], {
        ...testHost(),
        fetch: async () => new Response('not the approved package'),
      }),
    ).rejects.toThrow(/integrity/i);
    await expect(
      materializePluginEntries([entry({ ...source, package: '@scope/other' }, 'wrong-name')], {
        ...testHost(),
        fetch: async () => new Response(new Uint8Array(archive.bytes)),
      }),
    ).rejects.toThrow(/target mismatch/i);
    expect(fs.existsSync(path.join(workspace, 'cache', 'tampered'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'cache', 'wrong-name'))).toBe(false);
  });

  it('lists without downloading and verifies a pinned plugin before committing enablement', async () => {
    const archive = await stubRegistry('@scope/plugin', '1.0.0');
    const home = path.join(workspace, 'home');
    const origin = 'https://plugins.example';
    const platform = createNodePlatform();
    const snapshotPath = marketplaceSnapshotPath(home, {}, origin, platform.path);
    fs.mkdirSync(path.join(home, '.po'), { recursive: true });
    fs.writeFileSync(path.join(home, '.po', 'config.yaml'), `marketplace:\n  url: ${origin}\n`);
    fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
    fs.writeFileSync(
      snapshotPath,
      JSON.stringify({
        origin,
        document: {
          version: 1,
          marketplace: {
            name: 'po',
            plugins: [
              {
                name: 'plugin',
                source: { source: 'npm', package: '@scope/plugin', version: '1.0.0', integrity: archive.integrity },
              },
            ],
          },
        },
      }),
    );
    const fetchArchive = vi.fn(async () => new Response('corrupted'));
    vi.stubGlobal('fetch', fetchArchive);
    const host = {
      path: platform.path,
      readOrigin: async () => origin,
      fs: platform.env(workspace),
      homeDirectory: home,
    };
    expect((await readPluginSettings(host)).plugins.map((plugin) => plugin.name)).toContain('plugin@po');
    expect(fetchArchive).not.toHaveBeenCalled();
    const domainsFile = path.join(home, '.po', 'domains.yaml');
    await expect(setPluginEnabled(host, 'plugin@po', true)).rejects.toThrow(/verify/);
    expect(fs.existsSync(domainsFile)).toBe(false);
    fetchArchive.mockImplementation(async () => new Response(new Uint8Array(archive.bytes)));
    expect(
      (await setPluginEnabled(host, 'plugin@po', true)).plugins.find((plugin) => plugin.name === 'plugin@po')?.enabled,
    ).toBe(true);
    expect(fs.readFileSync(domainsFile, 'utf8')).toContain('plugin@po');
  });

  it('installs the latest npm plugin when the source names no version', async () => {
    const registry = await stubRegistry('@scope/plugin', '2.0.0');

    const [installed] = await materializePluginEntries(
      [entry({ type: 'npm', package: '@scope/plugin', registry: registry.url }, 'unversioned')],
      { ...testHost(), environment: { PO_HOME: poHome } },
    );

    expect(installed?.skillDiscovery).toBe('direct-children');
    expect(fs.existsSync(path.join(workspace, 'cache', 'unversioned', 'plugin.json'))).toBe(true);
  });

  it('reports a package the registry does not have rather than an empty cache', async () => {
    const registry = await stubRegistry('@scope/plugin', '1.0.0');

    await expect(
      materializePluginEntries([entry({ type: 'npm', package: '@scope/absent', registry: registry.url }, 'absent')], {
        ...testHost(),
        environment: { PO_HOME: poHome },
      }),
    ).rejects.toThrow(/Failed to install remote plugin absent/u);
    expect(fs.existsSync(path.join(workspace, 'cache', 'absent'))).toBe(false);
  });

  it('requires an admitted PoInvocation for git materialization', async () => {
    await expect(
      materializePluginEntries([entry({ type: 'git', url: 'https://example.invalid/repo.git' }, 'missing-runtime')], {
        fs: platform.env(workspace),
        path,
        spawnExtendedProcess: platform.spawnExtendedProcess!,
      }),
    ).rejects.toThrow(/requires an admitted PoInvocation/u);
  });

  it('kills the spawned git process and rejects when cancelled via signal', async () => {
    const controller = new AbortController();
    let killed = false;
    const fakeChild = {
      stdout: { on: vi.fn(), off: vi.fn() },
      stderr: { on: vi.fn(), off: vi.fn() },
      once: vi.fn(),
      off: vi.fn(),
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => {
        killed = true;
        return true;
      }),
    };
    const spawnExtendedProcess = vi.fn(() => fakeChild) as unknown as NonNullable<typeof platform.spawnExtendedProcess>;
    const pending = materializePluginEntries(
      [entry({ type: 'git', url: 'https://example.invalid/repo.git' }, 'abort')],
      {
        fs: platform.env(workspace),
        path,
        spawnExtendedProcess,
        invocation: { runExit: Effect.runPromiseExit },
        signal: controller.signal,
      },
    );
    await vi.waitFor(() => expect(spawnExtendedProcess).toHaveBeenCalledOnce());
    controller.abort(new Error('cancelled by caller'));
    await expect(pending).rejects.toThrow(/cancelled by caller/u);
    expect(killed).toBe(true);
  });
});
