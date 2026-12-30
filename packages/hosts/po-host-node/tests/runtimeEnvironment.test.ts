import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  getValidatedRuntimeEnvironment,
  initializeRuntimeEnvironment,
  NAMED_ENVIRONMENT_PORTS,
  packagedTestEnvironment,
} from '../src/services/runtimeEnvironment';

let temporary: string;
let checkout: string;
let home: string;
let env: NodeJS.ProcessEnv;
let argv: string[];
function packageAt(relative: string, name: string): void {
  const directory = path.join(checkout, relative);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ name }));
}
function initialize(cwd = checkout, entry = path.join(temporary, 'installed/po.mjs')): string | undefined {
  return initializeRuntimeEnvironment(pathToFileURL(entry).href, { argv, env, cwd, homeDir: home })?.checkoutRoot;
}

beforeEach(() => {
  temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-test-mode-')));
  checkout = path.join(temporary, 'checkout');
  home = path.join(temporary, 'home');
  fs.mkdirSync(checkout);
  fs.writeFileSync(path.join(checkout, 'pnpm-workspace.yaml'), 'packages: []');
  packageAt('packages/cli/po-cli', '@agimon-ai/po-cli');
  packageAt('packages/clients/po-web', '@agimon-ai/po-web');
  packageAt('layers/test/po-feature', '@agimon-ai/po-feature');
  argv = ['node', 'po', '--environment', 'test', 'serve'];
  env = { HOME: home, PO_HOME: path.join(home, '.po') };
});
afterEach(() => fs.rmSync(temporary, { recursive: true, force: true }));

describe('checkout environments', () => {
  it('assigns unique stable defaults to dev, test, staging and local', () => {
    expect(NAMED_ENVIRONMENT_PORTS).toEqual({
      dev: { port: 7633, headlessPort: 7634 },
      test: { port: 7733, headlessPort: 7734 },
      staging: { port: 7833, headlessPort: 7834 },
      local: { port: 7933, headlessPort: 7934 },
    });
  });

  it('pins all child paths to the checkout and overrides inherited stable home', () => {
    expect(initialize()).toBe(checkout);
    expect(argv).toEqual(['node', 'po', 'serve']);
    expect(env.PO_ENVIRONMENT).toBe('test');
    expect(env.PO_HOME).toBe(path.join(checkout, '.po/test'));
    expect(env.PI_CODING_AGENT_DIR).toBe(path.join(env.PO_HOME!, 'agent'));
    expect(env.PO_SERVER_COMMAND).toBe(path.join(checkout, 'packages/cli/po-cli/dist/bin/serve.mjs'));
    expect(JSON.parse(env.PO_CHECKOUT_PACKAGES!)['@agimon-ai/po-feature']).toBe(
      path.join(checkout, 'layers/test/po-feature'),
    );
    expect(getValidatedRuntimeEnvironment(env)?.checkoutRoot).toBe(checkout);
  });
  it('keeps inherited pins even when cwd is elsewhere', () => {
    initialize();
    argv = ['node', 'sync'];
    expect(initialize(home)).toBe(checkout);
  });
  it('uses executing checkout if cwd is not a checkout', () => {
    expect(initialize(home, path.join(checkout, 'packages/cli/po-cli/dist/bin/po.mjs'))).toBe(checkout);
  });
  it('prefers cwd checkout over executing checkout', () => {
    const other = path.join(temporary, 'other');
    fs.cpSync(checkout, other, { recursive: true });
    expect(initialize(other, path.join(checkout, 'packages/cli/po-cli/dist/bin/po.mjs'))).toBe(other);
  });
  it('leaves environment and legacy flags after the separator without mutating environment', () => {
    argv = ['node', 'po', 'run', '--', '--environment', 'dev', '--test'];
    const before = { ...env };
    expect(initialize()).toBeUndefined();
    expect(env).toEqual(before);
    expect(argv.slice(3)).toEqual(['--', '--environment', 'dev', '--test']);
  });
  it('fails actionably if no checkout can be found', () => {
    expect(() => initialize(home)).toThrow('requires a Po source checkout');
  });
  it('canonicalizes checkout aliases', () => {
    const link = path.join(temporary, 'alias');
    fs.symlinkSync(checkout, link);
    expect(initialize(link)).toBe(checkout);
  });
  it('rejects environment home symlink escapes without changing stable state', () => {
    const stable = path.join(home, '.po');
    fs.mkdirSync(stable, { recursive: true });
    fs.mkdirSync(path.join(checkout, '.po'));
    fs.symlinkSync(stable, path.join(checkout, '.po/test'));
    expect(() => initialize()).toThrow('directories without symlinks');
    expect(fs.readdirSync(stable)).toEqual([]);
  });
  it('rejects a environment-home alias to the repository configuration', () => {
    const configuration = path.join(checkout, '.po');
    fs.mkdirSync(configuration);
    fs.writeFileSync(path.join(configuration, 'presets.yaml'), 'unchanged');
    fs.symlinkSync('.', path.join(configuration, 'test'));
    expect(() => initialize()).toThrow('directories without symlinks');
    expect(fs.readdirSync(configuration).sort()).toEqual(['presets.yaml', 'test']);
    expect(fs.readFileSync(path.join(configuration, 'presets.yaml'), 'utf8')).toBe('unchanged');
  });
  it.each(['auth.json', 'models.json'])('rejects credential symlinks to stable %s', (file) => {
    initialize();
    const stable = path.join(home, '.po/agent');
    fs.mkdirSync(stable, { recursive: true });
    const source = path.join(stable, file);
    fs.writeFileSync(source, 'stable');
    const target = path.join(env.PI_CODING_AGENT_DIR!, file);
    fs.symlinkSync(source, target);
    expect(() => getValidatedRuntimeEnvironment(env)).toThrow('credentials must be private');
    argv.push('--environment=test');
    expect(() => initialize()).toThrow('credentials must be private');
    expect(fs.readFileSync(source, 'utf8')).toBe('stable');
  });
  it('marks only a new explicit environment boundary for harness reset', () => {
    initialize();
    expect(env.PO_ENVIRONMENT_RESET_HARNESS).toBe('1');
    delete env.PO_ENVIRONMENT_RESET_HARNESS;
    argv.push('--environment=test');
    initialize();
    expect(env.PO_ENVIRONMENT_RESET_HARNESS).toBeUndefined();
    argv = ['node', 'po'];
    initialize(home);
    expect(env.PO_ENVIRONMENT_RESET_HARNESS).toBeUndefined();
  });
  it('seeds auth/models once and privately', () => {
    const source = path.join(home, '.po/agent');
    fs.mkdirSync(source, { recursive: true });
    fs.writeFileSync(path.join(source, 'auth.json'), 'first');
    fs.writeFileSync(path.join(source, 'models.json'), 'models');
    initialize();
    const target = path.join(env.PI_CODING_AGENT_DIR!, 'auth.json');
    expect(fs.readFileSync(target, 'utf8')).toBe('first');
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    expect(fs.statSync(env.PI_CODING_AGENT_DIR!).mode & 0o777).toBe(0o700);
    fs.writeFileSync(path.join(source, 'auth.json'), 'second');
    argv.push('--environment=test');
    initialize();
    expect(fs.readFileSync(target, 'utf8')).toBe('first');
  });
  it.each([
    'PO_CHECKOUT_ROOT',
    'PO_HOME',
    'PI_CODING_AGENT_DIR',
    'PO_CHECKOUT_PACKAGES',
    'PO_WEB_PACKAGE_ROOT',
    'PO_SERVER_COMMAND',
  ])('rejects forged inherited %s', (key) => {
    initialize();
    env[key] = '/elsewhere';
    expect(() => getValidatedRuntimeEnvironment(env)).toThrow();
  });
  it.each(['..', '../dev', 'x/y', 'x\\y', 'config', 'agents', 'plugins', 'COM1', 'nul', 'DEV', 'release-check', ''])(
    'rejects unsafe name %j without creating a home',
    (name) => {
      argv = ['node', 'po', '--environment', name];
      expect(() => initialize()).toThrow('Invalid Po environment name');
      expect(fs.existsSync(path.join(checkout, '.po'))).toBe(false);
    },
  );

  it('rejects an omitted or conflicting selection and explains the removed flag', () => {
    argv = ['node', 'po', '--environment', '--', 'dev'];
    expect(() => initialize()).toThrow('--environment needs a name');
    argv = ['node', 'po', '--environment=dev', '--environment', 'test'];
    expect(() => initialize()).toThrow('Conflicting --environment');
    argv = ['node', 'po', '--test'];
    expect(() => initialize()).toThrow('Use --environment test');
  });

  it('resets the harness and keeps existing state when selecting a different home in the same checkout', () => {
    initialize();
    const testHome = env.PO_HOME!;
    const config = path.join(testHome, 'config.yaml');
    fs.writeFileSync(config, 'existing config');
    delete env.PO_ENVIRONMENT_RESET_HARNESS;
    argv.push('--environment=staging');
    expect(initialize()).toBe(checkout);
    expect(env.PO_ENVIRONMENT_RESET_HARNESS).toBe('1');
    expect(env.PO_HOME).toBe(path.join(checkout, '.po/staging'));
    expect(fs.readFileSync(config, 'utf8')).toBe('existing config');
  });

  it('uses the packaged test home without a checkout and rejects a different inherited home', () => {
    const context = packagedTestEnvironment(home);
    const packaged = { HOME: home, ...context.env };
    expect(context.home).toBe(path.join(home, '.po-test'));
    expect(getValidatedRuntimeEnvironment(packaged)).toEqual(context);
    expect(() => getValidatedRuntimeEnvironment({ ...packaged, PO_HOME: path.join(home, '.po') })).toThrow(
      'Invalid PO_HOME',
    );
    expect(() => getValidatedRuntimeEnvironment({ ...packaged, PO_CHECKOUT_PACKAGES: '{}' })).toThrow(
      'Invalid PO_CHECKOUT_ROOT',
    );
  });

  it('rejects a checkout home nested inside the stable home', () => {
    fs.mkdirSync(home);
    const stable = path.join(home, '.po');
    fs.renameSync(checkout, stable);
    expect(() => initialize(stable)).toThrow('must not use the stable Po home');
  });
  it('accepts a Po-managed worktree checkout under the stable home', () => {
    const worktree = path.join(home, '.po/git/worktrees/repo/branch');
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    fs.renameSync(checkout, worktree);
    expect(initialize(worktree)).toBe(worktree);
    expect(env.PO_HOME).toBe(path.join(worktree, '.po/test'));
  });
  it('accepts equivalent map ordering, but rejects escaped package targets', () => {
    initialize();
    env.PO_CHECKOUT_PACKAGES = JSON.stringify(
      Object.fromEntries(Object.entries(JSON.parse(env.PO_CHECKOUT_PACKAGES!)).reverse()),
    );
    expect(getValidatedRuntimeEnvironment(env)?.checkoutRoot).toBe(checkout);
    const packages = JSON.parse(env.PO_CHECKOUT_PACKAGES!);
    packages['@agimon-ai/po-feature'] = home;
    env.PO_CHECKOUT_PACKAGES = JSON.stringify(packages);
    expect(() => getValidatedRuntimeEnvironment(env)).toThrow('package map');
  });

  it('parses --log-level with or without --environment, projects PO_LOG_LEVEL, and splices argv', () => {
    const prodArgv = ['node', 'po', '--log-level', 'debug', '--port', '7533'];
    const prodEnv: NodeJS.ProcessEnv = { HOME: home };
    expect(
      initializeRuntimeEnvironment(import.meta.url, { argv: prodArgv, env: prodEnv, cwd: checkout, homeDir: home }),
    ).toBeUndefined();
    expect(prodEnv.PO_LOG_LEVEL).toBe('debug');
    expect(prodArgv).toEqual(['node', 'po', '--port', '7533']);

    const devArgv = ['node', 'po', '--environment', 'dev', '--log-level=WARNING', '--port', '7633'];
    const devEnv: NodeJS.ProcessEnv = { HOME: home };
    const devContext = initializeRuntimeEnvironment(import.meta.url, {
      argv: devArgv,
      env: devEnv,
      cwd: checkout,
      homeDir: home,
    });
    expect(devContext?.name).toBe('dev');
    expect(devEnv.PO_LOG_LEVEL).toBe('warn');
    expect(devArgv).toEqual(['node', 'po', '--port', '7633']);

    expect(() =>
      initializeRuntimeEnvironment(import.meta.url, {
        argv: ['node', 'po', '--log-level', 'verbose'],
        env: { HOME: home },
        cwd: checkout,
        homeDir: home,
      }),
    ).toThrow('Invalid --log-level value');

    expect(() =>
      initializeRuntimeEnvironment(import.meta.url, {
        argv: ['node', 'po', '--log-level', 'debug', '--log-level', 'error'],
        env: { HOME: home },
        cwd: checkout,
        homeDir: home,
      }),
    ).toThrow('Conflicting --log-level values');
  });
});
