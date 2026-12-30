import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const originalDirectory = process.cwd();
const temporaryRoots: string[] = [];
const CHECKOUT_ENV_VARS = ['PO_HOME', 'PO_ENVIRONMENT', 'PO_CHECKOUT_ROOT', 'PO_CHECKOUT_PACKAGES'] as const;

async function loadMain(): Promise<(argv?: readonly string[]) => Promise<number>> {
  vi.resetModules();
  const { main } = await import('../../src/bin/poRunner');
  return main;
}

function makeRepository(): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-shim-')));
  temporaryRoots.push(root);
  fs.mkdirSync(path.join(root, '.po'));
  return root;
}

/** Installs Runner into the shared runtime of a Po home kept inside the test repository. */
function installRunner(root: string): void {
  const poHome = path.join(root, '.po-home');
  vi.stubEnv('PO_HOME', poHome);
  const packageRoot = path.join(poHome, 'runtime', 'node_modules', '@agimon-ai', 'po-runner');
  fs.mkdirSync(packageRoot, { recursive: true });
  fs.writeFileSync(
    path.join(packageRoot, 'package.json'),
    JSON.stringify({
      name: '@agimon-ai/po-runner',
      type: 'module',
      exports: { './bin/cli': { import: './cli.mjs' } },
    }),
  );
  fs.writeFileSync(
    path.join(packageRoot, 'cli.mjs'),
    "export async function main(argv) { return argv.join(':') === 'list:--json' ? 23 : 24; }\n",
  );
}

beforeEach(() => {
  for (const key of CHECKOUT_ENV_VARS) vi.stubEnv(key, undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  process.chdir(originalDirectory);
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('po-runner compatibility shim', () => {
  it('remains importable when the caller has no file entrypoint', () => {
    const entry = new URL('../../dist/bin/poRunner.mjs', import.meta.url).href;
    const root = makeRepository();
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `process.argv[1] = 'missing-entrypoint'; await import(${JSON.stringify(entry)}); console.log('imported');`,
      ],
      { cwd: root, encoding: 'utf8', timeout: 10_000 },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('imported\n');
  });

  it('runs the built entrypoint through an installed-style symlink instead of silently exiting', () => {
    // Nx forces colour; the caller's NO_COLOR must not add a Node startup warning to this stderr assertion.
    vi.stubEnv('NO_COLOR', undefined);
    const root = makeRepository();
    installRunner(root);
    const executable = path.join(root, 'po-runner');
    fs.symlinkSync(new URL('../../dist/bin/poRunner.mjs', import.meta.url), executable);
    const result = spawnSync(process.execPath, [executable, 'list', '--json'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.stderr).toBe('');
    expect(result.status).toBe(23);
  });

  it('delegates to Runner from the shared runtime package store', async () => {
    const root = makeRepository();
    installRunner(root);
    const nested = path.join(root, 'src');
    fs.mkdirSync(nested);
    process.chdir(nested);

    const main = await loadMain();
    await expect(main(['list', '--json'])).resolves.toBe(23);
  });

  it('delegates informational flags outside repositories but not operands after --', async () => {
    const root = makeRepository();
    fs.rmdirSync(path.join(root, '.po'));
    installRunner(root);
    process.chdir(root);
    const main = await loadMain();
    for (const argv of [['--version'], ['-V'], ['-v'], ['--help'], ['status', '-h']]) {
      await expect(main(argv)).resolves.toBe(24);
    }
    expect(fs.readdirSync(path.join(root, '.po-home'))).toEqual(['runtime']);
    await expect(main(['input', '--', '--help'])).rejects.toThrow('inside a configured repository');
  });

  it('rejects incomplete checkout pins even with Runner installed', async () => {
    const root = makeRepository();
    fs.rmdirSync(path.join(root, '.po'));
    installRunner(root);
    vi.stubEnv('PO_CHECKOUT_PACKAGES', JSON.stringify({ '@agimon-ai/po-runner': root }));
    process.chdir(root);
    const main = await loadMain();
    await expect(main(['--version'])).rejects.toThrow('Missing PO_ENVIRONMENT');
  });

  it('ignores unrelated cwd packages and undeclared runtime dependencies', async () => {
    const root = makeRepository();
    fs.rmdirSync(path.join(root, '.po'));
    installRunner(root);
    const runtime = path.join(root, '.po-home', 'runtime');
    fs.writeFileSync(path.join(runtime, 'package.json'), '{}');
    fs.symlinkSync(path.join(runtime, 'node_modules'), path.join(root, 'node_modules'), 'dir');
    process.chdir(root);
    const main = await loadMain();
    await expect(main(['--help'])).rejects.toThrow('Po Runner is not installed');
  });

  it('does not retain Runner through the Po package closure', async () => {
    const root = makeRepository();
    process.chdir(root);

    const main = await loadMain();
    await expect(main([])).rejects.toThrow('Add @agimon-ai/po-runner to .po/presets.yaml and run po sync.');
  });
});
