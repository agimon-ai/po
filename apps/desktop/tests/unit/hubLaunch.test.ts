import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  initializeRuntimeEnvironment,
  packagedTestEnvironment,
  getValidatedRuntimeEnvironment,
} from '@agimon-ai/po-host-node/runtimeEnvironment';
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_HEADLESS_PORT,
  desktopEnvironment,
  DEFAULT_PORT,
  headlessArguments,
  headlessEntry,
  hubArguments,
  hubEntry,
  hubEnvironment as createEnvironment,
  LOOPBACK_HOST,
  packagedLaunchEnvironment as packagedEnvironment,
  presentationEnvironment,
  proxyUrlFromResolution,
  SHELL_ENVIRONMENT_MARKER,
  shellEnvironmentFromOutput,
  SYSTEM_CA_FLAG,
  systemProxyEnvironment,
} from '../../src/services/hubLaunch';

const launchHost = {
  path,
  pathToFileURL,
  platform: process.platform,
  arch: process.arch,
  homeDirectory: os.homedir(),
  getValidatedRuntimeEnvironment,
};
const hubEnvironment = createEnvironment.bind(undefined, launchHost);
const packagedLaunchEnvironment = packagedEnvironment.bind(undefined, packagedTestEnvironment);

describe('locating the staged runtime', () => {
  it('reads the presentation entry from the resources directory once packaged', () => {
    const entry = hubEntry(path, {
      resourcesPath: '/Apps/Po.app/Contents/Resources',
      packaged: true,
      projectRoot: '/x',
    });
    expect(entry).toBe(path.join('/Apps/Po.app/Contents/Resources', 'runtime', 'po-web', 'dist', 'bin', 'serve.mjs'));
  });

  it('reads the headless entry from the resources directory once packaged', () => {
    const entry = headlessEntry(path, {
      resourcesPath: '/Apps/Po.app/Contents/Resources',
      packaged: true,
      projectRoot: '/x',
    });
    expect(entry).toBe(path.join('/Apps/Po.app/Contents/Resources', 'runtime', 'po', 'dist', 'bin', 'serve.mjs'));
  });

  it('reads from the local build directory when running unpackaged', () => {
    const entry = hubEntry(path, { resourcesPath: '/ignored', packaged: false, projectRoot: '/repo/pkg' });
    expect(entry.startsWith(path.join('/repo/pkg', 'build', 'runtime'))).toBe(true);
  });
});

describe('the runtime handed to child processes', () => {
  it('sets distribution defaults only when the packaged launcher selects them', () => {
    const parent = { PO_DISTRIBUTION: 'desktop' };
    const entry = '/runtime/po-web/dist/bin/serve.mjs';
    expect(hubEnvironment(parent, entry).PO_DISTRIBUTION).toBeUndefined();
    expect(hubEnvironment(parent, entry, true).PO_DISTRIBUTION).toBe('desktop');
  });

  it('preserves validated checkout isolation without staged runtime overrides', () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-test-')));
    try {
      fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages: []');
      for (const [directory, name] of [
        ['packages/cli/po-cli', '@agimon-ai/po-cli'],
        ['packages/clients/po-web', '@agimon-ai/po-web'],
      ]) {
        fs.mkdirSync(path.join(root, directory!), { recursive: true });
        fs.writeFileSync(path.join(root, directory!, 'package.json'), JSON.stringify({ name }));
      }
      const parent: NodeJS.ProcessEnv = { HOME: path.join(root, 'home'), PO_ROOT: '/parent/repository' };
      initializeRuntimeEnvironment(pathToFileURL(path.join(root, 'desktop.cjs')).href, {
        argv: ['electron', 'desktop.cjs', '--environment', 'test'],
        env: parent,
        cwd: root,
      });
      const environment = hubEnvironment(parent, '/staged/po-web/dist/bin/serve.mjs', true);
      expect(environment).toMatchObject({
        PO_ENVIRONMENT: 'test',
        PO_CHECKOUT_ROOT: root,
        PO_HOME: path.join(root, '.po/test'),
        PI_CODING_AGENT_DIR: path.join(root, '.po/test/agent'),
        PO_ENVIRONMENT_RESET_HARNESS: '1',
        PO_CHECKOUT_PACKAGES: parent.PO_CHECKOUT_PACKAGES,
        PO_SERVER_COMMAND: path.join(root, 'packages/cli/po-cli/dist/bin/serve.mjs'),
        PO_WEB_PACKAGE_ROOT: path.join(root, 'packages/clients/po-web'),
        ELECTRON_RUN_AS_NODE: '1',
      });
      expect(environment.PO_ROOT).toBeUndefined();
      expect(environment.PO_PACKAGE_ROOT).toBeUndefined();
      expect(environment.PO_PACKAGE_CATALOG).toBeUndefined();
      expect(environment.PO_DISTRIBUTION).toBe('desktop');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects invalid inherited checkout context instead of launching stable children', () => {
    expect(() =>
      hubEnvironment({ PO_ENVIRONMENT: 'test', PO_CHECKOUT_ROOT: '/missing' }, '/runtime/serve.mjs'),
    ).toThrow('Invalid PO_CHECKOUT_ROOT');
  });

  it('uses signed test metadata and bundled paths despite inherited checkout switches', () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-packaged-')));
    try {
      const base = packagedLaunchEnvironment(
        {
          HOME: home,
          PO_ENVIRONMENT: 'dev',
          PO_HOME: '/wrong',
          PO_CHECKOUT_ROOT: '/wrong',
          PO_CHECKOUT_PACKAGES: '{}',
          PO_SERVER_COMMAND: '/wrong',
          PI_CODING_AGENT_DIR: '/wrong',
          ANTHROPIC_API_KEY: 'credential',
        },
        'test',
        home,
      );
      const environment = hubEnvironment(base, '/runtime/po-web/dist/bin/serve.mjs', true);
      expect(environment).toMatchObject({
        PO_ENVIRONMENT: 'test',
        PO_HOME: path.join(home, '.po-test'),
        PI_CODING_AGENT_DIR: path.join(home, '.po-test/agent'),
        PO_SERVER_COMMAND: '/runtime/po/dist/bin/serve.mjs',
        PO_WEB_PACKAGE_ROOT: '/runtime/po-web',
        PO_DISTRIBUTION: 'desktop',
        ANTHROPIC_API_KEY: 'credential',
      });
      expect(environment.PO_CHECKOUT_ROOT).toBeUndefined();
      expect(environment.PO_CHECKOUT_PACKAGES).toBeUndefined();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('does not let inherited named home change a normal packaged app', () => {
    expect(packagedLaunchEnvironment({ PO_ENVIRONMENT: 'test', PO_HOME: '/wrong' }, undefined, '/home')).toEqual({
      PO_DISTRIBUTION: 'desktop',
    });
    expect(() => packagedLaunchEnvironment({}, 'bad', '/home')).toThrow('Unsupported packaged');
  });

  it('turns this binary into Node for every descendant', () => {
    expect(hubEnvironment({ PATH: '/usr/bin' }, '/runtime/po-web/dist/bin/serve.mjs').ELECTRON_RUN_AS_NODE).toBe('1');
  });

  it('keeps provider configuration but drops a parent session composition', () => {
    const environment = hubEnvironment(
      { ANTHROPIC_API_KEY: 'secret', PO_ROOT: '/parent/repository', PO_STATE: '/parent/state.json' },
      '/runtime/po-web/dist/bin/serve.mjs',
    );
    expect(environment.ANTHROPIC_API_KEY).toBe('secret');
    expect(environment.PO_ROOT).toBeUndefined();
    expect(environment.PO_STATE).toBeUndefined();
  });

  it('uses the admitted home, environment, and target platform rather than the launching process', () => {
    const homeDirectory = '/admitted';
    const environment = createEnvironment(
      {
        ...launchHost,
        homeDirectory,
        platform: 'win32',
        arch: 'arm64',
        getValidatedRuntimeEnvironment: (base, home) => {
          expect(base).toEqual({ PATH: '/only' });
          expect(home).toBe(homeDirectory);
          return undefined;
        },
      },
      { PATH: '/only' },
      '/runtime/po-web/dist/bin/serve.mjs',
    );
    expect(environment.PO_CLOUDFLARED).toMatch(/cloudflared\.exe$/);
    expect(environment.PO_RMUX_BINARY).toContain('po-runner-rmux-win32-arm64');
    expect(environment.HOME).toBeUndefined();
  });

  it('points dynamic commands and native tools at the runtime artifact', () => {
    const environment = hubEnvironment({}, '/runtime/po-web/dist/bin/serve.mjs');
    expect(environment.PO_SERVER_COMMAND).toBe(path.join('/runtime', 'po', 'dist', 'bin', 'serve.mjs'));
    expect(environment.PO_AGENT_COMMAND).toBeUndefined();
    expect(environment.PO_SYNC_COMMAND).toBeUndefined();
    expect(environment.PO_PACKAGE_ROOT).toBe(path.join('/runtime', 'node_modules', '@agimon-ai', 'po-cli'));
    expect(environment.PO_BOOTSTRAP_ENTRY).toBeUndefined();
    expect(environment.PO_PACKAGE_CATALOG).toBe(path.join('/runtime', 'catalog', 'index.json'));
    expect(environment.PO_NPM_CLI).toBeUndefined();
    expect(environment.PO_WEB_MODULE).toBe('file:///runtime/po-web/dist/index.mjs');
    expect(environment.PO_WEB_DIST).toBeUndefined();
    expect(environment.PO_WEB_PACKAGE_ROOT).toBe(path.join('/runtime', 'po-web'));
    expect(environment.PO_VITE_PACKAGE_ROOT).toBeUndefined();
    expect(environment.PO_CLOUDFLARED).toBe(
      path.join('/runtime', 'vendor', 'cloudflared', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared'),
    );
    expect(environment.PO_TAILCAT).toBe(path.join('/runtime', 'vendor', 'tailcat', 'tailcat'));
    expect(environment.NODE_PATH).toBe(path.join('/runtime', 'node_modules'));
    expect(environment.PO_RMUX_BINARY).toBe(
      path.join(
        '/runtime',
        'node_modules',
        '@agimon-ai',
        `po-runner-rmux-${process.platform}-${process.arch}`,
        'vendor',
        'bin',
        'rmux',
      ),
    );
    expect(environment.PO_RTK_BINARY).toBe(
      path.join(
        '/runtime',
        'node_modules',
        '@agimon-ai',
        `po-runner-rtk-${process.platform}-${process.arch}`,
        'vendor',
        'bin',
        'rtk',
      ),
    );
  });
});

describe('proxies and certificates for child processes', () => {
  const entry = '/runtime/po-web/dist/bin/serve.mjs';

  it('turns on Node env proxy support and always reaches loopback directly', () => {
    const environment = hubEnvironment({}, entry);
    expect(environment.NODE_USE_ENV_PROXY).toBe('1');
    expect(environment.NO_PROXY).toBe('localhost,127.0.0.1,::1');
    expect(environment.no_proxy).toBe(environment.NO_PROXY);
  });

  it('keeps inherited exclusions, preferring no_proxy as Node does, and adds loopback once', () => {
    const environment = hubEnvironment({ no_proxy: 'corp.example, localhost', NO_PROXY: 'ignored.example' }, entry);
    expect(environment.NO_PROXY).toBe('corp.example,localhost,127.0.0.1,::1');
    expect(environment.no_proxy).toBe(environment.NO_PROXY);
    expect(hubEnvironment({ NO_PROXY: 'corp.example' }, entry).NO_PROXY).toBe('corp.example,localhost,127.0.0.1,::1');
  });

  it('drops inherited Po switches but keeps native push credentials and PO_LOG_LEVEL', () => {
    const environment = hubEnvironment(
      {
        PO_PACKAGE_ROOT: '/stale',
        PO_SESSION_ID: 'old',
        PO_APNS_KEY_ID: 'ABCDEFGHIJ',
        PO_FCM_SERVICE_ACCOUNT_FILE: '/fcm.json',
        PO_LOG_LEVEL: 'warn',
        PO_LOG_LEVEL_EXTRA: 'ignored',
      },
      entry,
    );
    expect(environment.PO_PACKAGE_ROOT).not.toBe('/stale');
    expect(environment.PO_SESSION_ID).toBeUndefined();
    expect(environment.PO_ENVIRONMENT).toBeUndefined();
    expect(environment.PO_APNS_KEY_ID).toBe('ABCDEFGHIJ');
    expect(environment.PO_FCM_SERVICE_ACCOUNT_FILE).toBe('/fcm.json');
    expect(environment.PO_LOG_LEVEL).toBe('warn');
    expect(environment.PO_LOG_LEVEL_EXTRA).toBeUndefined();
  });

  it('reads the first usable entry of a Chromium proxy resolution', () => {
    expect(proxyUrlFromResolution('PROXY proxy.corp:8080; DIRECT')).toBe('http://proxy.corp:8080');
    expect(proxyUrlFromResolution('HTTPS secure.corp:443')).toBe('https://secure.corp:443');
    expect(proxyUrlFromResolution('SOCKS5 socks.corp:1080; HTTP plain.corp:3128')).toBe('http://plain.corp:3128');
    expect(proxyUrlFromResolution('DIRECT')).toBeUndefined();
    expect(proxyUrlFromResolution('DIRECT; PROXY proxy.corp:8080')).toBeUndefined();
    expect(proxyUrlFromResolution('SOCKS socks.corp:1080')).toBeUndefined();
    expect(proxyUrlFromResolution('')).toBeUndefined();
  });

  it('fills each proxy variable from the system proxy only when the parent left it unset', () => {
    const system = { https: 'http://proxy.corp:8080', http: 'http://proxy.corp:8080' };
    expect(systemProxyEnvironment({}, system)).toEqual({
      HTTPS_PROXY: 'http://proxy.corp:8080',
      HTTP_PROXY: 'http://proxy.corp:8080',
    });
    expect(systemProxyEnvironment({ https_proxy: 'http://mine:1', HTTP_PROXY: ' ' }, system)).toEqual({
      HTTP_PROXY: 'http://proxy.corp:8080',
    });
    expect(systemProxyEnvironment({}, {})).toEqual({});
  });

  it('passes the filled proxy through to the children', () => {
    const environment = hubEnvironment({ ...systemProxyEnvironment({}, { https: 'http://proxy.corp:8080' }) }, entry);
    expect(environment.HTTPS_PROXY).toBe('http://proxy.corp:8080');
  });
});

describe('login shell environment for child processes', () => {
  it('reads every variable between the markers and ignores startup-file output and shell bookkeeping', () => {
    const captured = ['PATH=/Users/me/.nvm/bin:/usr/bin', 'JAVA_HOME=/opt/jdk', 'NOTE=two\nlines', 'SHLVL=2', 'PWD=/'];
    const output = `Last login: Mon\n${SHELL_ENVIRONMENT_MARKER}${captured.join('\0')}\0${SHELL_ENVIRONMENT_MARKER}\nbye`;
    expect(shellEnvironmentFromOutput(output)).toEqual({
      PATH: '/Users/me/.nvm/bin:/usr/bin',
      JAVA_HOME: '/opt/jdk',
      NOTE: 'two\nlines',
    });
  });

  it('reports nothing when the shell printed no marked environment', () => {
    expect(shellEnvironmentFromOutput('zsh: command not found: env')).toBeUndefined();
    expect(shellEnvironmentFromOutput(`${SHELL_ENVIRONMENT_MARKER}${SHELL_ENVIRONMENT_MARKER}`)).toBeUndefined();
  });
});

describe('desktopEnvironment policy', () => {
  const source = {
    HOME: '/Users/me',
    PATH: '/usr/bin',
    JAVA_HOME: '/opt/jdk',
    GITHUB_TOKEN: 'secret',
    aws_profile: 'dev',
    PO_CHECKOUT_ROOT: '/repo',
  };

  it('passes everything by default and lets set win', () => {
    expect(desktopEnvironment(source, { set: { JAVA_HOME: '/opt/jdk21', EXTRA: '1' } })).toEqual({
      ...source,
      JAVA_HOME: '/opt/jdk21',
      EXTRA: '1',
    });
  });

  it('excludes and restricts by case-insensitive wildcard, but never drops core or PO_ variables', () => {
    expect(desktopEnvironment(source, { exclude: ['*_token', 'AWS_*', 'PATH'] })).toEqual({
      HOME: '/Users/me',
      PATH: '/usr/bin',
      JAVA_HOME: '/opt/jdk',
      PO_CHECKOUT_ROOT: '/repo',
    });
    expect(desktopEnvironment(source, { includeOnly: ['JAVA_*'] })).toEqual({
      HOME: '/Users/me',
      PATH: '/usr/bin',
      JAVA_HOME: '/opt/jdk',
      PO_CHECKOUT_ROOT: '/repo',
    });
    expect(desktopEnvironment(source, { inherit: 'core' })).toEqual({
      HOME: '/Users/me',
      PATH: '/usr/bin',
      PO_CHECKOUT_ROOT: '/repo',
    });
  });

  it('treats pattern characters other than * literally', () => {
    expect(desktopEnvironment({ A_B: '1', AXB: '2' }, { exclude: ['A.B'] })).toEqual({ A_B: '1', AXB: '2' });
  });
});
describe('canonical child arguments', () => {
  it('starts the client-neutral server with a token file and protocol port', () => {
    expect(
      headlessArguments(
        {
          headlessEntry: '/server/serve.mjs',
          headlessPort: DEFAULT_HEADLESS_PORT,
          tokenFile: '/tmp/t',
        },
        {},
      ),
    ).toEqual([
      '--max-old-space-size=10240',
      SYSTEM_CA_FLAG,
      '/server/serve.mjs',
      '--auth-token-file',
      '/tmp/t',
      '--no-session',
      '--name',
      'Po Desktop',
      '--web',
      '7534',
    ]);
  });

  it('starts without optional packages only when Safe Mode was chosen', () => {
    const plan = { headlessEntry: '/server/serve.mjs', headlessPort: DEFAULT_HEADLESS_PORT, tokenFile: '/tmp/t' };
    const normal = headlessArguments(plan, {});
    expect(normal).not.toContain('--safe-mode');
    expect(headlessArguments({ ...plan, safeMode: false }, {})).toEqual(normal);
    const safe = headlessArguments({ ...plan, safeMode: true }, {});
    expect(safe.indexOf('--safe-mode')).toBeGreaterThan(safe.indexOf('/server/serve.mjs'));
    expect(safe.filter((argument) => argument !== '--safe-mode')).toEqual(normal);
  });

  it.each(['--max-old-space-size=2048', '--max_old_space_size=2048', '--max-old_space-size 2048'])(
    'preserves an operator heap setting in NODE_OPTIONS: %s',
    (flag) => {
      const plan = { headlessEntry: '/server/serve.mjs', headlessPort: DEFAULT_HEADLESS_PORT, tokenFile: '/tmp/t' };
      const environment = hubEnvironment(
        { NODE_OPTIONS: `--trace-warnings ${flag}` },
        '/runtime/po-web/dist/bin/serve.mjs',
      );
      expect(headlessArguments(plan, environment)).toEqual(headlessArguments(plan, {}).slice(1));
      expect(environment.NODE_OPTIONS).toBe(`--trace-warnings ${flag}`);
    },
  );

  it('defaults the heap with unrelated NODE_OPTIONS', () => {
    expect(
      headlessArguments(
        { headlessEntry: '/server/serve.mjs', headlessPort: DEFAULT_HEADLESS_PORT, tokenFile: '/tmp/t' },
        { NODE_OPTIONS: '--trace-warnings' },
      )[0],
    ).toBe('--max-old-space-size=10240');
  });

  it('gives only the presentation the per-launch Po Cloud key, after the PO_ filter', () => {
    const plan = {
      entry: '/runtime/po-web/dist/bin/serve.mjs',
      environment: hubEnvironment(
        { PATH: '/usr/bin', PO_WEB_CLOUD_KEY: 'inherited' },
        '/runtime/po-web/dist/bin/serve.mjs',
      ),
    };
    expect(presentationEnvironment({ ...plan, cloudKey: 'launch-key' }).PO_WEB_CLOUD_KEY).toBe('launch-key');
    expect(presentationEnvironment(plan).PO_WEB_CLOUD_KEY).toBeUndefined();
    expect(presentationEnvironment({ ...plan, cloudKey: 'launch-key' }).PATH).toBe('/usr/bin');
    expect(plan.environment.PO_WEB_CLOUD_KEY).toBeUndefined();
  });

  it('starts the presentation proxy against the headless endpoint', () => {
    expect(
      hubArguments({
        entry: '/web/serve.mjs',
        host: LOOPBACK_HOST,
        port: DEFAULT_PORT,
        headlessPort: DEFAULT_HEADLESS_PORT,
        token: 'secret',
      }),
    ).toEqual([
      '/web/serve.mjs',
      '--host',
      '127.0.0.1',
      '--port',
      '7533',
      '--headless-url',
      'http://127.0.0.1:7534',
      '--headless-token',
      'secret',
    ]);
  });
});
