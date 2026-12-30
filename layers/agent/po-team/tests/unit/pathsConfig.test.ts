import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Path } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

const testFs = createNodePlatform().env(process.cwd());

import { resetConfigDirNameCache, resolveConfigDirName, resolveWatchPath } from '../../src/services/codingAgentHost';
import {
  getAgentDir,
  getConfigDirName,
  getProjectConfigDir,
  PI_CODING_AGENT_PACKAGE_ROOT_ENV,
  resolveChildCwd,
} from '../../src/services/configDir';
import {
  createSessionScope,
  scopeResultsDir,
  scopeRunsDir,
  sessionsRootDir,
  sessionScopeDir,
  sessionScopeKey,
  resolveTempScopeId,
  tempRootDir,
} from '../../src/services/sessionPaths';
import { testPath } from '../support/testPath';

const temporaryDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-team-paths-'));
  temporaryDirs.push(dir);
  return dir;
}

/** A package root the resolver will accept, with an optional configDir. */
function writeCodingAgentPackage(configDir: string | undefined): string {
  const dir = makeTempDir();
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: '@earendil-works/pi-coding-agent',
      ...(configDir === undefined ? {} : { piConfig: { configDir } }),
    }),
  );
  return dir;
}

afterEach(() => {
  resetConfigDirNameCache();
  delete process.env[PI_CODING_AGENT_PACKAGE_ROOT_ENV];
  while (temporaryDirs.length > 0) {
    const dir = temporaryDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('resolveTempScopeId', () => {
  it('prefers the uid, which the environment cannot spoof', () => {
    const id = resolveTempScopeId({ getuid: () => 501, env: { USER: 'someone-else' } });
    expect(id).toBe('uid-501');
  });

  it('falls back to the environment when there is no uid', () => {
    expect(resolveTempScopeId({ getuid: undefined, env: { USER: 'ada' } })).toBe('user-ada');
  });

  it('prefers USERNAME over USER over LOGNAME', () => {
    const env = { USERNAME: 'first', USER: 'second', LOGNAME: 'third' };
    expect(resolveTempScopeId({ getuid: undefined, env })).toBe('user-first');
    expect(resolveTempScopeId({ getuid: undefined, env: { USER: 'second', LOGNAME: 'third' } })).toBe('user-second');
    expect(resolveTempScopeId({ getuid: undefined, env: { LOGNAME: 'third' } })).toBe('user-third');
  });

  it('cannot be made to traverse out of the temp root', () => {
    const id = resolveTempScopeId({ getuid: undefined, env: { USER: '../../etc/passwd' } });

    // Separators are stripped, so the result is always a single segment. Dots
    // survive, but the mandatory `user-` prefix means the segment can never be
    // `.` or `..`, which is what would actually traverse.
    expect(id).toBe('user-..-..-etc-passwd');
    expect(id).not.toContain('/');
    expect(id).not.toContain(path.sep);
    expect(path.join(os.tmpdir(), id)).toBe(path.join(os.tmpdir(), 'user-..-..-etc-passwd'));
  });

  it('cannot produce a bare dot segment even from a dot-only name', () => {
    expect(resolveTempScopeId({ getuid: undefined, env: { USER: '..' } })).toBe('user-..');
    expect(resolveTempScopeId({ getuid: undefined, env: { USER: '.' } })).toBe('user-.');
  });

  it('never yields an empty segment', () => {
    expect(resolveTempScopeId({ getuid: undefined, env: { USER: '///' } })).toBe('user-unknown');
  });

  it('uses os.userInfo when the environment is bare', () => {
    const id = resolveTempScopeId({ getuid: undefined, env: {}, userInfo: () => ({ username: 'grace' }) });
    expect(id).toBe('user-grace');
  });

  it('falls back to the home directory when userInfo throws', () => {
    const id = resolveTempScopeId({
      getuid: undefined,
      env: { HOME: '/home/ada' },
      userInfo: () => {
        throw new Error('no passwd entry');
      },
    });
    // The leading separator becomes a dash, which the trim then removes.
    expect(id).toBe('home-home-ada');
  });

  it('reaches the shared scope only when every source fails', () => {
    const id = resolveTempScopeId({
      getuid: undefined,
      env: {},
      userInfo: () => ({ username: null }),
      homedir: () => {
        throw new Error('no home');
      },
    });
    expect(id).toBe('shared');
  });
});

describe('filesystem roots', () => {
  const tempRoot = { temporaryDirectory: os.tmpdir(), env: process.env, homedir: os.homedir };

  it('names the root for this package, not its predecessor', () => {
    expect(path.basename(tempRootDir(testPath, tempRoot)).startsWith('po-team-')).toBe(true);
    expect(tempRootDir(testPath, tempRoot)).not.toContain('pi-subagents');
  });

  it('scopes the root per user so a shared tmpdir cannot collide', () => {
    expect(path.basename(tempRootDir(testPath, tempRoot))).toBe(`po-team-${resolveTempScopeId(tempRoot)}`);
    expect(path.dirname(tempRootDir(testPath, tempRoot))).toBe(os.tmpdir());
  });

  it('puts every session under one sessions root, not loose in the temp root', () => {
    expect(path.dirname(sessionsRootDir(testPath, tempRoot))).toBe(tempRootDir(testPath, tempRoot));
    const scope = createSessionScope('session-under-test');
    expect(path.dirname(sessionScopeDir(testPath, scope, tempRoot))).toBe(sessionsRootDir(testPath, tempRoot));
  });

  it("derives every per-session directory from that session's own scope", () => {
    const scope = createSessionScope('session-under-test');
    const scopeDir = sessionScopeDir(testPath, scope, tempRoot);
    for (const dir of [scopeResultsDir(testPath, scope, tempRoot), scopeRunsDir(testPath, scope, tempRoot)])
      expect(path.dirname(dir)).toBe(scopeDir);
  });

  it('keeps the per-session subdirectories distinct', () => {
    const scope = createSessionScope('session-under-test');
    const dirs = [scopeResultsDir(testPath, scope, tempRoot), scopeRunsDir(testPath, scope, tempRoot)];
    expect(new Set(dirs).size).toBe(dirs.length);
  });

  it('gives two sessions completely disjoint trees, which is the point', () => {
    const first = sessionScopeDir(testPath, createSessionScope('session-one'), tempRoot);
    const second = sessionScopeDir(testPath, createSessionScope('session-two'), tempRoot);
    expect(first).not.toBe(second);
    expect(first.startsWith(second)).toBe(false);
    expect(second.startsWith(first)).toBe(false);
  });

  it('hashes the session id rather than sanitizing it, so two ids cannot collide on one directory', () => {
    // Sanitizing would map both of these onto the same segment.
    expect(sessionScopeKey('a/b')).not.toBe(sessionScopeKey('a:b'));
    expect(sessionScopeKey('x')).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('resolveConfigDirName', () => {
  it("prefers the loaded module's own export", async () => {
    expect(await resolveConfigDirName(testPath, { CONFIG_DIR_NAME: '.custom' })).toBe('.custom');
  });

  it('ignores a blank or non-string module export', async () => {
    const packageRoot = writeCodingAgentPackage('.fromroot');
    expect(
      await resolveConfigDirName(
        testPath,
        { CONFIG_DIR_NAME: '   ' },
        undefined,
        packageRoot,
        testFs,
        BACKGROUND_CONTEXT,
      ),
    ).toBe('.fromroot');
    expect(
      await resolveConfigDirName(testPath, { CONFIG_DIR_NAME: 42 }, undefined, packageRoot, testFs, BACKGROUND_CONTEXT),
    ).toBe('.fromroot');
  });

  it('reads the configured package root', async () => {
    const packageRoot = writeCodingAgentPackage('.rebranded');
    expect(await resolveConfigDirName(testPath, undefined, undefined, packageRoot, testFs, BACKGROUND_CONTEXT)).toBe(
      '.rebranded',
    );
  });

  it('ignores a package root belonging to a different package', async () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'something-else', piConfig: { configDir: '.nope' } }),
    );
    expect(await resolveConfigDirName(testPath, undefined, undefined, dir, testFs, BACKGROUND_CONTEXT)).toBe('.pi');
  });

  it('walks upward from the entry point', async () => {
    const packageRoot = writeCodingAgentPackage('.walked');
    const nested = path.join(packageRoot, 'dist', 'bin');
    fs.mkdirSync(nested, { recursive: true });
    const entryPoint = path.join(nested, 'cli.js');
    fs.writeFileSync(entryPoint, '');

    expect(await resolveConfigDirName(testPath, undefined, entryPoint, undefined, testFs, BACKGROUND_CONTEXT)).toBe(
      '.walked',
    );
  });

  it('defaults to .pi when nothing declares a name', async () => {
    expect(await resolveConfigDirName(testPath, undefined, undefined, makeTempDir(), testFs, BACKGROUND_CONTEXT)).toBe(
      '.pi',
    );
  });

  it('defaults to .pi when the manifest is malformed', async () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, 'package.json'), 'not json');
    expect(await resolveConfigDirName(testPath, undefined, undefined, dir, testFs, BACKGROUND_CONTEXT)).toBe('.pi');
  });

  it('defaults to .pi when the package declares no configDir', async () => {
    expect(
      await resolveConfigDirName(
        testPath,
        undefined,
        undefined,
        writeCodingAgentPackage(undefined),
        testFs,
        BACKGROUND_CONTEXT,
      ),
    ).toBe('.pi');
  });
});

describe('getConfigDirName', () => {
  it('resolves once per package root and reuses the answer', async () => {
    const packageRoot = writeCodingAgentPackage('.memoized');
    const environment = { [PI_CODING_AGENT_PACKAGE_ROOT_ENV]: packageRoot };
    expect(await getConfigDirName(testPath, environment, testFs, BACKGROUND_CONTEXT)).toBe('.memoized');

    // The installation cannot change under a live process, so an edit to it
    // must not be observed until the cache is explicitly reset.
    fs.writeFileSync(
      path.join(packageRoot, 'package.json'),
      JSON.stringify({ name: '@earendil-works/pi-coding-agent', piConfig: { configDir: '.changed' } }),
    );
    expect(await getConfigDirName(testPath, environment, testFs, BACKGROUND_CONTEXT)).toBe('.memoized');

    resetConfigDirNameCache();
    expect(await getConfigDirName(testPath, environment, testFs, BACKGROUND_CONTEXT)).toBe('.changed');
  });

  it('builds the project config dir from the resolved name', async () => {
    const environment = { [PI_CODING_AGENT_PACKAGE_ROOT_ENV]: writeCodingAgentPackage('.proj') };
    expect(await getProjectConfigDir(testPath, '/repo', environment, testFs, BACKGROUND_CONTEXT)).toBe(
      path.join('/repo', '.proj'),
    );
  });
});

describe('getAgentDir', () => {
  const original = process.env.PI_CODING_AGENT_DIR;

  afterEach(() => {
    if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = original;
  });

  it('expands a bare tilde to the home directory', () => {
    process.env.PI_CODING_AGENT_DIR = '~';
    expect(getAgentDir(testPath, process.env, os.homedir())).toBe(os.homedir());
  });

  it('expands a tilde prefix', () => {
    process.env.PI_CODING_AGENT_DIR = '~/agents';
    expect(getAgentDir(testPath, process.env, os.homedir())).toBe(path.join(os.homedir(), 'agents'));
  });

  it('uses an absolute override as given', () => {
    process.env.PI_CODING_AGENT_DIR = '/opt/agents';
    expect(getAgentDir(testPath, process.env, os.homedir())).toBe('/opt/agents');
  });

  it("defaults under Po's home whatever the coding agent's config directory is called", () => {
    delete process.env.PI_CODING_AGENT_DIR;
    process.env[PI_CODING_AGENT_PACKAGE_ROOT_ENV] = writeCodingAgentPackage('.dflt');
    expect(getAgentDir(testPath, { HOME: os.homedir() }, os.homedir())).toBe(path.join(os.homedir(), '.po', 'agent'));
  });
});

describe('resolveChildCwd', () => {
  it.each(['C:\\workspace', '\\\\server\\share\\project'])('uses the injected Windows dialect for %s', (root) => {
    const win = Path.make({ ...testPath, ...path.win32 });
    const child = 'nested\\..\\target';
    expect(resolveChildCwd(win, root, child)).toBe(path.win32.resolve(root, child));
  });
  it('inherits the parent cwd when the child declares none', () => {
    expect(resolveChildCwd(testPath, '/base', undefined)).toBe('/base');
  });

  it('keeps an absolute child cwd', () => {
    expect(resolveChildCwd(testPath, '/base', '/elsewhere')).toBe('/elsewhere');
  });

  it('resolves a relative child cwd against the parent', () => {
    expect(resolveChildCwd(testPath, '/base', 'sub/dir')).toBe(path.resolve('/base', 'sub/dir'));
  });
});

describe('resolveWatchPath', () => {
  it('resolves through to the real path', async () => {
    expect(await resolveWatchPath('/short/path', async () => '/real/long/path')).toBe('/real/long/path');
  });

  it('falls back to the given path when it cannot be resolved', async () => {
    expect(
      await resolveWatchPath('/not/yet/created', async () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }),
    ).toBe('/not/yet/created');
  });
});
