import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { HARNESS_STATE_KEYS } from '@agimon-ai/po-config/harnessState';
import { HARNESS_STATE_POINTER } from '@agimon-ai/po-config/harnessStore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const AGENT_DIR_ENV = 'PI_CODING_AGENT_DIR';

async function loadEntry(): Promise<string | undefined> {
  vi.resetModules();
  const { prepareAgentDirectory } = await import('../../src/bin/agentDirectory');
  await prepareAgentDirectory(process.env).initializeAgentDirectory();
  return process.env[AGENT_DIR_ENV];
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Po's agent directory entry", () => {
  let home: string;
  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-agent-directory-')));
    vi.stubEnv('HOME', home);
    vi.stubEnv('PO_HOME', undefined);
    vi.stubEnv('PO_ENVIRONMENT', undefined);
    vi.stubEnv('PO_CHECKOUT_ROOT', undefined);
    vi.stubEnv('PO_CHECKOUT_PACKAGES', undefined);
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it("replaces a PI_CODING_AGENT_DIR exported for plain Pi with Po's own", async () => {
    vi.stubEnv(AGENT_DIR_ENV, path.join(os.homedir(), '.pi', 'agent'));

    await expect(loadEntry()).resolves.toBe(path.join(os.homedir(), '.po', 'agent'));
  });

  it.each([new Error('read failed'), 'read failed'])(
    'reports import failures but still pins the agent directory (%s)',
    async (failure) => {
      vi.stubEnv(AGENT_DIR_ENV, undefined);
      vi.resetModules();
      const importer = await import('../../src/composition/piAgentImport');
      vi.spyOn(importer, 'importPiAgent').mockImplementation(({ onNotice }) => {
        onNotice('Skipped invalid settings');
        return Promise.reject(failure);
      });
      const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
      try {
        const { prepareAgentDirectory } = await import('../../src/bin/agentDirectory');
        await prepareAgentDirectory(process.env).initializeAgentDirectory();
        expect(stderr).toHaveBeenCalledWith('[po] Skipped invalid settings\n');
        expect(process.env[AGENT_DIR_ENV]).toBe(path.join(home, '.po', 'agent'));
        expect(stderr).toHaveBeenCalledWith(
          expect.stringContaining('Could not import settings from ~/.pi/agent: read failed'),
        );
      } finally {
        vi.restoreAllMocks();
      }
    },
  );

  it('follows PO_HOME', async () => {
    const poHome = path.join(home, 'po-home-override');
    vi.stubEnv(AGENT_DIR_ENV, undefined);
    vi.stubEnv('PO_HOME', poHome);

    await expect(loadEntry()).resolves.toBe(path.join(poHome, 'agent'));
  });
});

describe('po --environment', () => {
  const originalArgv = process.argv;
  let home: string;
  let root: string;

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-test-home-')));
    root = path.join(home, 'checkout');
    for (const [directory, name] of [
      ['packages/cli/po-cli', '@agimon-ai/po-cli'],
      ['packages/clients/po-web', '@agimon-ai/po-web'],
    ]) {
      fs.mkdirSync(path.join(root, directory!), { recursive: true });
      fs.writeFileSync(path.join(root, directory!, 'package.json'), JSON.stringify({ name }));
    }
    fs.writeFileSync(path.join(root, 'pnpm-workspace.yaml'), 'packages: []');
    vi.spyOn(process, 'cwd').mockReturnValue(root);
    vi.stubEnv('HOME', home);
    vi.stubEnv('PI_CODING_AGENT_DIR', undefined);
    vi.stubEnv('PO_CHECKOUT_ROOT', undefined);
    vi.stubEnv('PO_ENVIRONMENT_RESET_HARNESS', undefined);
    vi.stubEnv('PO_HOME', undefined);
    vi.stubEnv('PO_ENVIRONMENT', undefined);
    vi.stubEnv('PO_CHECKOUT_PACKAGES', undefined);
    vi.stubEnv('PO_WEB_PACKAGE_ROOT', undefined);
    vi.stubEnv('PO_SERVER_COMMAND', undefined);
    process.argv = ['node', 'po', '--environment', 'test', 'serve'];
  });

  afterEach(() => {
    process.argv = originalArgv;
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('moves Po to the checkout test home, strips the flag, and skips the legacy migration', async () => {
    await expect(loadEntry()).resolves.toBe(path.join(root, '.po/test', 'agent'));
    expect(process.argv).toEqual(['node', 'po', 'serve']);
    expect(process.env.PO_ENVIRONMENT).toBe('test');
    expect(fs.existsSync(path.join(root, '.po/test', 'migration.json'))).toBe(false);
    // This module lives outside the fixture checkout, like an installed launcher: it must not seed.
    expect(fs.existsSync(path.join(root, '.po/test', 'presets.yaml'))).toBe(false);
  });

  it('seeds the named home, not the stable one, from the checkout-owned CLI', async () => {
    vi.doMock('@agimon-ai/po-host-node', async (importOriginal) => {
      const original = await importOriginal<typeof import('@agimon-ai/po-host-node')>();
      return {
        ...original,
        createNodePlatform: () => {
          const platform = original.createNodePlatform();
          // Ownership is proven by location: report this source tree as the fixture checkout.
          const localFiles = {
            ...platform.localFiles,
            realpath: async () => path.resolve(import.meta.dirname, '../..'),
          };
          return { ...platform, localFiles };
        },
      };
    });
    try {
      await loadEntry();
    } finally {
      vi.doUnmock('@agimon-ai/po-host-node');
    }
    const named = fs.readdirSync(path.join(root, '.po/test'));
    expect(named).toEqual(expect.arrayContaining(['config.yaml', 'domains.yaml', 'presets.yaml', 'profiles.yaml']));
    expect(fs.existsSync(path.join(home, '.po', 'domains.yaml'))).toBe(false);
  });

  it('maps the selected checkout and pins its web and server children', async () => {
    await loadEntry();
    const packages = JSON.parse(process.env.PO_CHECKOUT_PACKAGES!) as Record<string, string>;
    expect(process.env.PO_CHECKOUT_ROOT).toBe(fs.realpathSync(root));
    expect(process.env.PO_WEB_PACKAGE_ROOT).toBe(packages['@agimon-ai/po-web']);
    expect(process.env.PO_SERVER_COMMAND).toBe(path.join(packages['@agimon-ai/po-cli']!, 'dist/bin/serve.mjs'));
  });

  it('keeps initialized test children isolated without the flag', async () => {
    await loadEntry();
    process.argv = ['node', 'po', 'sync'];
    await expect(loadEntry()).resolves.toBe(path.join(root, '.po/test', 'agent'));
    expect(process.argv).toEqual(['node', 'po', 'sync']);
  });

  it('rejects uninitialized inherited test mode', async () => {
    process.argv = ['node', 'po', 'sync'];
    vi.stubEnv('PO_ENVIRONMENT', 'test');
    await expect(loadEntry()).rejects.toThrow('Invalid PO_CHECKOUT_ROOT');
  });

  it('clears inherited stable harness state on the test boundary', async () => {
    for (const key of [HARNESS_STATE_POINTER, ...Object.values(HARNESS_STATE_KEYS)]) vi.stubEnv(key, 'stable');
    await loadEntry();
    for (const key of [HARNESS_STATE_POINTER, ...Object.values(HARNESS_STATE_KEYS)])
      expect(process.env[key]).toBeUndefined();
    expect(process.env.PO_ENVIRONMENT_RESET_HARNESS).toBeUndefined();
  });

  it('preserves legitimate composed harness state in validated inherited test children', async () => {
    await loadEntry();
    process.argv = ['node', 'po', 'serve'];
    for (const key of [HARNESS_STATE_POINTER, ...Object.values(HARNESS_STATE_KEYS)])
      vi.stubEnv(key, 'test-composition');
    await loadEntry();
    for (const key of [HARNESS_STATE_POINTER, ...Object.values(HARNESS_STATE_KEYS)])
      expect(process.env[key]).toBe('test-composition');
  });

  it('consumes a direct web boundary marker in its CLI child', async () => {
    await loadEntry();
    process.argv = ['node', 'po', 'serve'];
    vi.stubEnv('PO_ENVIRONMENT_RESET_HARNESS', '1');
    vi.stubEnv(HARNESS_STATE_POINTER, '/stable/state.json');
    await loadEntry();
    expect(process.env[HARNESS_STATE_POINTER]).toBeUndefined();
    expect(process.env.PO_ENVIRONMENT_RESET_HARNESS).toBeUndefined();
  });

  it('leaves --environment after -- for the command', async () => {
    process.argv = ['node', 'po', 'run', '--', '--environment', 'test'];

    await expect(loadEntry()).resolves.toBe(path.join(home, '.po', 'agent'));
    expect(process.argv).toEqual(['node', 'po', 'run', '--', '--environment', 'test']);
  });

  it('resets the harness when switching named environments in the same checkout', async () => {
    await loadEntry();
    vi.stubEnv(HARNESS_STATE_POINTER, '/test/harness.json');
    process.argv = ['node', 'po', '--environment', 'dev', 'serve'];
    await expect(loadEntry()).resolves.toBe(path.join(root, '.po/dev', 'agent'));
    expect(process.env[HARNESS_STATE_POINTER]).toBeUndefined();
    expect(process.env.PO_ENVIRONMENT).toBe('dev');
  });

  it('keeps a packaged test child out of legacy migration and checkout handoff', async () => {
    const { packagedTestEnvironment } = await import('@agimon-ai/po-host-node/runtimeEnvironment');
    const context = packagedTestEnvironment(home);
    for (const [key, value] of Object.entries(context.env)) vi.stubEnv(key, value);
    process.argv = ['node', 'po', 'serve'];
    const { prepareAgentDirectory } = await import('../../src/bin/agentDirectory');
    const entry = prepareAgentDirectory(process.env);
    await entry.initializeAgentDirectory();
    expect(process.env[AGENT_DIR_ENV]).toBe(path.join(home, '.po-test/agent'));
    expect(fs.existsSync(path.join(context.home, 'migration.json'))).toBe(false);
    expect(entry.runtimeEnvironment?.checkoutRoot).toBeUndefined();
  });

  it('copies the stable login once, privately, and never overwrites it', async () => {
    const stableAgent = path.join(home, '.po', 'agent');
    fs.mkdirSync(stableAgent, { recursive: true });
    fs.writeFileSync(path.join(stableAgent, 'auth.json'), 'stable-auth');
    fs.writeFileSync(path.join(stableAgent, 'models.json'), 'stable-models');
    const testAgent = path.join(root, '.po/test', 'agent');
    fs.mkdirSync(testAgent, { recursive: true });
    fs.writeFileSync(path.join(testAgent, 'models.json'), 'test-models');

    await loadEntry();

    expect(fs.readFileSync(path.join(testAgent, 'auth.json'), 'utf8')).toBe('stable-auth');
    expect(fs.statSync(path.join(testAgent, 'auth.json')).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(testAgent, 'models.json'), 'utf8')).toBe('test-models');
  });

  it('replaces even a stable PO_HOME with the checkout test home', async () => {
    vi.stubEnv('PO_HOME', path.join(home, '.po'));
    await expect(loadEntry()).resolves.toBe(path.join(root, '.po/test', 'agent'));
  });
});
