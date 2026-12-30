import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  getValidatedRuntimeEnvironment,
  initializeRuntimeEnvironment,
} from '@agimon-ai/po-host-node/runtimeEnvironment';
import { afterEach, describe, expect, it } from 'vitest';

import {
  buildEnvironment,
  buildLocalPackages,
  localBuildsPath,
  localBuildStamp,
} from '../../src/composition/syncService/localBuilds';

const temporaryRoots: string[] = [];
const MEBIBYTE = 1024 * 1024;
const WRITER_DELAY_S = 2;
const MILLISECONDS_PER_SECOND = 1000;
const SETTLE_MARGIN_MS = 700;

function settle(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** The pids still in the process group a fake build recorded in `group`. */
function groupMembers(directory: string): number[] {
  const group = Number(fs.readFileSync(path.join(directory, 'group'), 'utf8').trim());
  const listing = spawnSync('ps', ['-A', '-o', 'pid=,pgid='], { encoding: 'utf8' }).stdout;
  return listing
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([, pgid]) => pgid === group)
    .map(([pid]) => pid ?? 0);
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/** A local package with a decoy pnpm whose build runs `script`. */
function fixture(script: string) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-local-builds-')));
  temporaryRoots.push(base);
  const bin = path.join(base, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'pnpm'), `#!/bin/sh\nexit 91\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(base, 'pnpm-lock.yaml'), '');
  const directory = path.join(base, 'package');
  fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({ name: 'local', main: 'dist/index.js', scripts: { build: script } }),
  );
  fs.writeFileSync(path.join(directory, 'src', 'index.ts'), 'export {};\n');
  const globalRoot = path.join(base, 'home', '.po');
  const input = {
    globalRoot,
    environment: { PATH: `${bin}:/usr/bin:/bin` },
    directories: [directory],
    onCommand: () => undefined,
    onNotice: () => undefined,
  };
  return { directory, globalRoot, input };
}

describe('local package builds', () => {
  it('skips installs and warm rebuilds, then builds only the edited leaf', async () => {
    const { directory, input } = fixture('mkdir -p dist; echo built >> dist/index.js');
    const base = path.dirname(directory);
    const directories = Array.from({ length: 50 }, (_, index) => {
      const root = path.join(base, 'plugin-' + String(index));
      fs.mkdirSync(path.join(root, 'src'), { recursive: true });
      fs.writeFileSync(path.join(root, 'src/index.ts'), 'export {};');
      fs.writeFileSync(
        path.join(root, 'package.json'),
        JSON.stringify({
          name: path.basename(root),
          main: 'dist/index.js',
          dependencies: { 'missing-workspace-package': 'workspace:*' },
          scripts: { build: 'mkdir -p dist; echo built >> dist/index.js' },
        }),
      );
      return root;
    });
    const commands: string[] = [];
    const run = () => buildLocalPackages({ ...input, directories, onCommand: (cmd) => commands.push(cmd) });
    const cold = await run();
    expect([...cold.values()].filter((item) => item.status === 'built')).toHaveLength(50);
    expect(commands).toHaveLength(50);
    commands.length = 0;
    const warm = await run();
    expect([...warm.values()].filter((item) => item.status === 'cached')).toHaveLength(50);
    expect(commands).toHaveLength(0);
    const leaf = directories[23]!;
    fs.writeFileSync(path.join(leaf, 'src/index.ts'), 'export const changed = true;');
    const changed = await run();
    expect(changed.get(leaf)).toEqual({ status: 'built' });
    expect(commands).toHaveLength(1);
    for (const root of directories) {
      expect(fs.readFileSync(path.join(root, 'dist/index.js'), 'utf8')).toBe(
        root === leaf ? 'built\nbuilt\n' : 'built\n',
      );
      expect(fs.existsSync(path.join(root, 'upm.lock'))).toBe(false);
    }
  }, 30_000);
  it('awaits recursive source stamps and ignores nested node_modules', async () => {
    const { directory } = fixture('exit 0');
    const stamp = await localBuildStamp(directory);
    const nested = path.join(directory, 'src', 'nested');
    fs.mkdirSync(path.join(nested, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(nested, 'node_modules', 'ignored.ts'), 'ignored');
    expect(await localBuildStamp(directory)).toBe(stamp);
    fs.writeFileSync(path.join(nested, 'entry.ts'), 'export const nested = true;');
    expect(await localBuildStamp(directory)).not.toBe(stamp);
    fs.rmSync(path.join(directory, 'src'), { recursive: true });
    fs.rmSync(path.join(directory, 'package.json'));
    expect(await localBuildStamp(directory)).toBe(await localBuildStamp(directory));
  });

  it('runs bundled UPM even with only system shell tools and a pnpm lockfile', async () => {
    const { directory, input } = fixture('echo ok > built.txt');
    const result = await buildLocalPackages({ ...input, environment: { PATH: '/bin' } });
    expect(result.get(directory)).toEqual({ status: 'built' });
    expect(fs.readFileSync(path.join(directory, 'built.txt'), 'utf8').trim()).toBe('ok');
  });

  it('reports unreadable manifests without building', async () => {
    const { directory, input } = fixture('exit 0');
    fs.writeFileSync(path.join(directory, 'package.json'), 'not json');
    expect((await buildLocalPackages(input)).get(directory)).toEqual({
      status: 'failed',
      reason: `'${directory}' has no readable package.json`,
    });
  });

  it('awaits every declared built entry before accepting a package without a build script', async () => {
    const { directory, input } = fixture('exit 0');
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      JSON.stringify({
        main: './entry.js',
        exports: { '.': ['./entry.js', './missing.js'], './wild/*': './src/*' },
      }),
    );
    fs.writeFileSync(path.join(directory, 'entry.js'), '');
    expect((await buildLocalPackages(input)).get(directory)).toEqual({
      status: 'failed',
      reason: 'it has no build script and no built entries',
    });
    fs.writeFileSync(path.join(directory, 'missing.js'), '');
    expect((await buildLocalPackages(input)).get(directory)).toEqual({ status: 'cached' });
    fs.writeFileSync(path.join(directory, 'package.json'), '{}');
    expect((await buildLocalPackages(input)).get(directory)?.status).toBe('failed');
  });

  it('strips unrelated Po and harness variables from ordinary builds', () => {
    expect(
      buildEnvironment({
        PATH: '/usr/bin:/bin',
        HOME: '/temporary/home',
        PO_HOME: '/unvalidated/home',
        PO_OTHER: 'secret',
        PI_CODING_AGENT_DIR: '/unvalidated/agent',
        CLAUDECODE: '1',
        CODEX_SESSION: 'secret',
        MCP_UI_VIEWER: 'secret',
        npm_config_user_agent: 'secret',
      }),
    ).toEqual({ PATH: '/usr/bin:/bin', HOME: '/temporary/home' });
  });

  it('forwards only validated test pins to builds so nested Po stays isolated', async () => {
    const { directory, input } = fixture(
      `'${process.execPath}' -e 'require("fs").writeFileSync("build-env.json", JSON.stringify(process.env))'`,
    );
    const checkout = path.dirname(directory);
    for (const [relative, name] of [
      ['packages/cli/po-cli', '@agimon-ai/po-cli'],
      ['packages/clients/po-web', '@agimon-ai/po-web'],
    ]) {
      const root = path.join(checkout, relative);
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name }));
    }
    fs.writeFileSync(path.join(checkout, 'pnpm-workspace.yaml'), 'packages: []\n');
    const environment: NodeJS.ProcessEnv = {
      ...input.environment,
      PO_OTHER: 'secret',
      PI_OTHER: 'secret',
      CLAUDECODE: '1',
      CODEX_SESSION: 'secret',
    };
    initializeRuntimeEnvironment(pathToFileURL(path.join(checkout, 'packages/cli/po-cli/dist/bin/cli.mjs')).href, {
      argv: ['node', 'po', '--environment', 'test'],
      env: environment,
      cwd: checkout,
      homeDir: path.join(checkout, 'fake-home'),
    });
    const context = getValidatedRuntimeEnvironment(environment);
    expect(context).toBeDefined();
    expect(buildEnvironment(environment)).toEqual({ ...input.environment, ...context?.env });

    await expect(buildLocalPackages({ ...input, environment })).resolves.toEqual(
      new Map([[directory, { status: 'built' }]]),
    );
    const child = JSON.parse(fs.readFileSync(path.join(directory, 'build-env.json'), 'utf8')) as NodeJS.ProcessEnv;
    expect(getValidatedRuntimeEnvironment(child)).toEqual(context);
    expect(child.PO_OTHER).toBeUndefined();
    expect(child.PI_OTHER).toBeUndefined();
    expect(child.CLAUDECODE).toBeUndefined();
    expect(child.CODEX_SESSION).toBeUndefined();
  });

  it('does not run a named sync build in a pinned checkout package, even through an alias', async () => {
    const { directory, input } = fixture('exit 0');
    const checkout = path.dirname(directory);
    const cli = path.join(checkout, 'packages/cli/po-cli');
    const web = path.join(checkout, 'packages/clients/po-web');
    for (const [root, name] of [
      [cli, '@agimon-ai/po-cli'],
      [web, '@agimon-ai/po-web'],
    ] as const) {
      fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'package.json'),
        JSON.stringify({ name, scripts: { build: 'echo changed > dist/live' } }),
      );
    }
    fs.writeFileSync(path.join(web, 'dist/live'), 'serving');
    fs.writeFileSync(path.join(checkout, 'pnpm-workspace.yaml'), 'packages: []\n');
    const environment: NodeJS.ProcessEnv = { ...input.environment };
    initializeRuntimeEnvironment(pathToFileURL(path.join(cli, 'dist/bin/cli.mjs')).href, {
      argv: ['node', 'po', '--environment', 'test'],
      env: environment,
      cwd: checkout,
      homeDir: path.join(checkout, 'fake-home'),
    });
    const alias = path.join(checkout, 'alias');
    fs.symlinkSync(web, alias, 'junction');
    const outcomes = await buildLocalPackages({
      ...input,
      globalRoot: path.join(checkout, '.po/test'),
      directories: [web, alias],
      environment,
    });
    for (const root of [web, alias])
      expect(outcomes.get(root)).toMatchObject({
        status: 'failed',
        reason: expect.stringContaining('shared checkout'),
      });
    expect(fs.readFileSync(path.join(web, 'dist/live'), 'utf8')).toBe('serving');

    // The developer builds the checkout: a build newer than every source file is ready as it is.
    const source = path.join(web, 'src/index.ts');
    const entries = ['dist/index.mjs', 'dist/other.mjs'].map((entry) => path.join(web, entry));
    fs.mkdirSync(path.dirname(source));
    fs.writeFileSync(source, 'export {};');
    for (const entry of entries) fs.writeFileSync(entry, '');
    fs.writeFileSync(
      path.join(web, 'package.json'),
      JSON.stringify({
        name: '@agimon-ai/po-web',
        exports: { '.': './dist/index.mjs', './other': './dist/other.mjs', './package.json': './package.json' },
        scripts: { build: 'echo changed > dist/live' },
      }),
    );
    const at = (file: string, seconds: number) => fs.utimesSync(file, seconds, seconds);
    const build = async () =>
      (
        await buildLocalPackages({
          ...input,
          globalRoot: path.join(checkout, '.po/test'),
          directories: [web],
          environment,
        })
      ).get(web);
    at(source, 2000);
    at(entries[0]!, 3000);
    at(entries[1]!, 1000);
    // One entry is older than the source, so that build did not finish.
    expect(await build()).toMatchObject({ status: 'failed', reason: expect.stringContaining('pnpm build') });
    at(entries[1]!, 3000);
    expect(await build()).toEqual({ status: 'cached' });
    const stamps = JSON.parse(fs.readFileSync(localBuildsPath(path.join(checkout, '.po/test')), 'utf8')) as object;
    expect(stamps).toEqual({ [web]: await localBuildStamp(web) });
    at(source, 4000);
    expect(await build()).toMatchObject({ status: 'failed' });
    expect(fs.readFileSync(path.join(web, 'dist/live'), 'utf8')).toBe('serving');
  });

  it('rejects invalid inherited test context before spawning a build', async () => {
    const { directory, globalRoot, input } = fixture('touch should-not-build');

    await expect(
      buildLocalPackages({ ...input, environment: { ...input.environment, PO_ENVIRONMENT: 'test' } }),
    ).rejects.toThrow();
    expect(fs.existsSync(path.join(directory, 'should-not-build'))).toBe(false);
    expect(fs.existsSync(localBuildsPath(globalRoot))).toBe(false);
  });

  it('does not invalidate source stamps when repository-local test state changes', async () => {
    const { directory, input } = fixture('exit 0');
    const testHome = path.join(directory, '.po', 'test');
    const stamp = await localBuildStamp(directory);
    await expect(buildLocalPackages(input)).resolves.toEqual(new Map([[directory, { status: 'built' }]]));

    fs.mkdirSync(path.join(testHome, 'agent'), { recursive: true });
    fs.writeFileSync(path.join(testHome, 'agent', 'settings.json'), '{"changed":true}');
    fs.writeFileSync(path.join(testHome, 'runtime.json'), '{"port":7634}');

    expect(await localBuildStamp(directory)).toBe(stamp);
    await expect(buildLocalPackages(input)).resolves.toEqual(new Map([[directory, { status: 'cached' }]]));
  });

  it('builds a package whose build prints more than 1 MiB', async () => {
    const { directory, input } = fixture(
      `head -c ${String(2 * MEBIBYTE)} /dev/zero | tr '\\0' 'x'\nhead -c ${String(2 * MEBIBYTE)} /dev/zero | tr '\\0' 'y' >&2`,
    );

    const outcomes = await buildLocalPackages(input);

    expect(outcomes.get(directory)).toEqual({ status: 'built' });
  });

  it('keeps only the tail of a failed build that prints more than 1 MiB of stderr', async () => {
    const { directory, input } = fixture(
      `i=0; while [ $i -lt 40000 ]; do echo "noise line $i padded to make the output long enough" >&2; i=$((i+1)); done\necho "the real error" >&2\nexit 3`,
    );

    const outcome = await buildLocalPackages(input).then((outcomes) => outcomes.get(directory));

    expect(outcome).toMatchObject({ status: 'failed', reason: 'upm run build failed (exit 3)' });
    const stderr = outcome?.status === 'failed' ? (outcome.stderr ?? []) : [];
    expect(stderr.at(-1)).toBe('the real error');
    expect(stderr.length).toBeLessThanOrEqual(20);
  });

  it('stops a build that runs past the timeout and reports it as failed', async () => {
    const { directory, globalRoot, input } = fixture('sleep 30');
    const started = Date.now();

    const outcomes = await buildLocalPackages({ ...input, timeoutMs: 300 });

    expect(outcomes.get(directory)).toMatchObject({
      status: 'failed',
      reason: 'upm run build failed (timed out after 0.3 s)',
    });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(fs.existsSync(localBuildsPath(globalRoot))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'stops every process the build started at the timeout, so none writes afterwards',
    async () => {
      // The grandchild records its process group, then writes the marker long after the timeout.
      const { directory, input } = fixture(
        `(sleep ${String(WRITER_DELAY_S)}; echo late > marker) &\nps -o pgid= -p $! > group\nsleep 30`,
      );

      // The fake build needs time to write `group` under a loaded test run (sh plus `ps`); the
      // timeout still fires before the writer's delay, so the marker can only appear if the kill missed it.
      const outcomes = await buildLocalPackages({
        ...input,
        timeoutMs: WRITER_DELAY_S * MILLISECONDS_PER_SECOND - 500,
      });

      expect(outcomes.get(directory)).toMatchObject({ status: 'failed' });
      await settle(WRITER_DELAY_S * MILLISECONDS_PER_SECOND + SETTLE_MARGIN_MS);
      expect(fs.existsSync(path.join(directory, 'marker'))).toBe(false);
      expect(groupMembers(directory)).toEqual([]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'stops a writer the build left running and does not report it built',
    async () => {
      const { directory, globalRoot, input } = fixture(
        `(sleep ${String(WRITER_DELAY_S)}; mkdir -p dist; echo late > dist/index.js) &\nps -o pgid= -p $! > group\nexit 0`,
      );

      const outcome = await buildLocalPackages(input).then((outcomes) => outcomes.get(directory));

      expect(outcome).toMatchObject({ status: 'failed', reason: expect.stringContaining('left processes running') });
      await settle(WRITER_DELAY_S * MILLISECONDS_PER_SECOND + SETTLE_MARGIN_MS);
      expect(fs.existsSync(path.join(directory, 'dist', 'index.js'))).toBe(false);
      expect(groupMembers(directory)).toEqual([]);
      expect(fs.existsSync(localBuildsPath(globalRoot))).toBe(false);
    },
  );

  it('records the stamp after the build, so a build that writes into src stays cached', async () => {
    const { directory, globalRoot, input } = fixture('sleep 0.05; echo "export const v = 1;" > src/generated.ts');

    await expect(buildLocalPackages(input)).resolves.toEqual(new Map([[directory, { status: 'built' }]]));
    const recorded = JSON.parse(fs.readFileSync(localBuildsPath(globalRoot), 'utf8')) as Record<string, string>;

    expect(recorded[directory]).toBe(await localBuildStamp(directory));
    await expect(buildLocalPackages(input)).resolves.toEqual(new Map([[directory, { status: 'cached' }]]));
  });
});
