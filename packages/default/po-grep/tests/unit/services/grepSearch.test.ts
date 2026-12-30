import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import paths, { dirname, join } from 'node:path';

import type { FileSystem } from '@agimon-ai/po-core/platform';
import { NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { rgPath } from '@vscode/ripgrep';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { grepSearch, type GrepSearchRequest } from '../../../src/services/grepSearch';

let root = '';

beforeEach(async () => {
  // ripgrep anchors globs at its working directory, which the operating system reports without symbolic links.
  root = await realpath(await mkdtemp(join(tmpdir(), 'po-grep-search-')));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

type Tree = Record<string, string | Buffer>;

async function build(tree: Tree): Promise<void> {
  for (const [path, content] of Object.entries(tree)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

interface Options {
  readonly path?: string;
  readonly glob?: string;
  readonly context?: number;
  readonly ignoreCase?: boolean;
  readonly literal?: boolean;
}

/** The oracle: the bundled ripgrep, sorted so its parallel walk is deterministic, run from the same cwd. */
function ripgrep(pattern: string, options: Options): string {
  const args = ['--sort', 'path', '--color', 'never', '--no-heading', '--with-filename', '--line-number'];
  if (options.ignoreCase) args.push('--ignore-case');
  if (options.literal) args.push('--fixed-strings');
  if (options.context !== undefined) args.push('--context', String(options.context));
  if (options.glob !== undefined) args.push('--glob', options.glob);
  args.push('--', pattern, join(root, options.path ?? '.'));
  const result = spawnSync(rgPath, args, { cwd: root, encoding: 'utf8' });
  if (result.status !== 0 && result.status !== 1) throw new Error(result.stderr);
  return result.stdout.trimEnd();
}

function request(pattern: string, options: Options, filesystem: FileSystem): GrepSearchRequest {
  return {
    filesystem,
    paths,
    pattern,
    target: join(root, options.path ?? '.').replace(/\/\.$/u, ''),
    cwd: root,
    signal: undefined,
    ...(options.glob !== undefined ? { glob: options.glob } : {}),
    ...(options.context !== undefined ? { context: options.context } : {}),
    ...(options.ignoreCase ? { ignoreCase: true } : {}),
    ...(options.literal ? { literal: true } : {}),
  };
}

async function search(pattern: string, options: Options = {}) {
  const result = await grepSearch(request(pattern, options, new NodeExecutionEnv({ cwd: root })));
  return { ...result, text: result.lines.join('\n') };
}

const lines = (...rows: string[]): string => `${rows.join('\n')}\n`;

const BASE: Tree = {
  'a.txt': lines('one needle', 'two', 'three', 'four', 'five needle', 'six', 'seven', 'eight', 'nine', 'ten needle'),
  'crlf.txt': 'needle crlf\r\nx\r\n',
  'keep.txt': lines('needle keep'),
  'sub/s.md': lines('needle sub', 'Needle upper'),
  'sub/deep/d.ts': lines('x', 'needle deep', 'y'),
  'vis/v.ts': lines('needle vis'),
  'empty.txt': '',
  'nonewline.txt': 'needle tail',
  'special.txt': lines('a.b needle (x)', 'a+b'),
};

describe('grepSearch against ripgrep', () => {
  it.each<[string, string, Options]>([
    ['a plain directory search', 'needle', {}],
    ['ignore case', 'needle', { ignoreCase: true }],
    ['a literal with regex metacharacters', 'a.b needle (x)', { literal: true }],
    ['a regex', 'ne+dle [a-z]+$', {}],
    ['no match', 'zzzz-absent', {}],
    ['context zero (no separators)', 'needle', { context: 0 }],
    ['context one', 'needle', { context: 1 }],
    ['context two across files', 'needle', { context: 2 }],
    ['a subdirectory target', 'needle', { path: 'sub' }],
    ['a file target', 'needle', { path: 'a.txt' }],
    ['a file target ignores the glob', 'needle', { path: 'a.txt', glob: '*.md' }],
    ['an include glob', 'needle', { glob: '*.md' }],
    ['an exclude glob', 'needle', { glob: '!*.md' }],
    ['an anchored glob', 'needle', { glob: 'vis/*.ts' }],
    ['a recursive glob', 'needle', { glob: '**/d.ts' }],
    ['a brace glob', 'needle', { glob: '*.{md,ts}' }],
    ['a character class glob', 'needle', { glob: '[kv]*.*' }],
  ])('matches for %s', async (_name, pattern, options) => {
    await build(BASE);
    const expected = ripgrep(pattern, options);
    const actual = await search(pattern, options);
    expect(actual.text).toBe(expected);
    expect(actual.matches).toBe(expected === '' ? 0 : actual.lines.filter((line) => /:\d+:/u.test(line)).length);
  });

  it('keeps a carriage return and a final line without a newline', async () => {
    await build(BASE);
    const { text } = await search('needle', { path: 'crlf.txt' });
    expect(text).toBe(`${join(root, 'crlf.txt')}:1:needle crlf\r`);
    expect((await search('tail', { path: 'nonewline.txt' })).text).toBe(`${join(root, 'nonewline.txt')}:1:needle tail`);
  });

  describe('hidden files and directories', () => {
    const hidden: Tree = {
      '.dotfile': lines('needle dot'),
      '.hid/h.txt': lines('needle hidden'),
      'visible/.inner': lines('needle inner'),
      'visible/shown.txt': lines('needle shown'),
    };

    it.each<[string, Options]>([
      ['skips hidden entries while walking', {}],
      ['searches a hidden directory named as the target', { path: '.hid' }],
      ['searches a hidden file named as the target', { path: '.dotfile' }],
      ['includes a hidden file an include glob names', { glob: '*.dotfile' }],
      ['includes a nested hidden file an include glob names', { glob: '.inner' }],
      ['does not enter a hidden directory for an include glob', { glob: 'h.txt' }],
    ])('%s', async (_name, options) => {
      await build(hidden);
      expect((await search('needle', options)).text).toBe(ripgrep('needle', options));
    });
  });

  describe('ignore files', () => {
    const repo: Tree = {
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.gitignore': lines('*.log', '/build', 'cache/', '!keep.log', 'docs/*.tmp', '**/gen/'),
      'app.log': lines('needle log'),
      'keep.log': lines('needle kept log'),
      'build/out.js': lines('needle build'),
      'src/build/inner.js': lines('needle nested build'),
      'cache/c.txt': lines('needle cache dir'),
      'cache.txt': lines('needle cache file'),
      'docs/a.tmp': lines('needle tmp'),
      'docs/sub/b.tmp': lines('needle deep tmp'),
      'src/gen/g.ts': lines('needle gen'),
      'src/.gitignore': lines('local.txt', '!/local.keep'),
      'src/local.txt': lines('needle local'),
      'src/local.keep': lines('needle local keep'),
      'src/main.ts': lines('needle main'),
    };

    it('applies .gitignore rules, negations, anchors and directory-only patterns inside a repository', async () => {
      await build(repo);
      expect((await search('needle')).text).toBe(ripgrep('needle', {}));
    });

    it('applies the .gitignore of a parent when the search starts in a subdirectory', async () => {
      await build(repo);
      expect((await search('needle', { path: 'src' })).text).toBe(ripgrep('needle', { path: 'src' }));
    });

    it('does not read .gitignore without a git repository, as ripgrep does not', async () => {
      await build(Object.fromEntries(Object.entries(repo).filter(([path]) => !path.startsWith('.git/'))));
      const expected = ripgrep('needle', {});
      expect(expected).toContain('app.log');
      expect((await search('needle')).text).toBe(expected);
    });

    it('applies .ignore and .rgignore with or without a repository, the latter over the former', async () => {
      await build({
        '.ignore': lines('*.tmp', 'skip/'),
        '.rgignore': lines('!keep.tmp', 'rg.txt'),
        'a.tmp': lines('needle a'),
        'keep.tmp': lines('needle keep'),
        'rg.txt': lines('needle rg'),
        'skip/s.txt': lines('needle skip'),
        'ok.txt': lines('needle ok'),
      });
      const expected = ripgrep('needle', {});
      expect(expected).toContain('keep.tmp');
      expect(expected).not.toContain('a.tmp');
      expect((await search('needle')).text).toBe(expected);
    });

    it('lets an include glob override an ignore file, as ripgrep does', async () => {
      await build(repo);
      const expected = ripgrep('needle', { glob: 'app.log' });
      expect(expected).toContain('app.log');
      expect((await search('needle', { glob: 'app.log' })).text).toBe(expected);
    });

    it('searches an ignored file named as the target', async () => {
      await build(repo);
      expect((await search('needle', { path: 'app.log' })).text).toBe(ripgrep('needle', { path: 'app.log' }));
    });
  });

  describe('binary files', () => {
    const binary: Tree = {
      'text.txt': lines('needle text'),
      'bin.dat': Buffer.from('abc\0needle\n'),
      'bin2.dat': Buffer.from('needle early\nabc\0needle late\nmore\n'),
      'quiet.dat': Buffer.from('abc\0nothing here\n'),
    };

    it('skips binary files while walking a directory', async () => {
      await build(binary);
      expect((await search('needle')).text).toBe(ripgrep('needle', {}));
    });

    it.each(['bin.dat', 'bin2.dat'])('reports a binary file named as the target that matches (%s)', async (path) => {
      await build(binary);
      const expected = ripgrep('needle', { path });
      expect(expected).toContain('binary file matches');
      expect((await search('needle', { path })).text).toBe(expected);
    });

    it('reports nothing for a binary file named as the target that does not match', async () => {
      await build(binary);
      expect((await search('needle', { path: 'quiet.dat' })).text).toBe(ripgrep('needle', { path: 'quiet.dat' }));
    });
  });

  it('does not follow symbolic links met while walking', async () => {
    await build({ 'real/r.txt': lines('needle real'), 'plain.txt': lines('needle plain') });
    await symlink(join(root, 'real'), join(root, 'linkdir'));
    await symlink(join(root, 'plain.txt'), join(root, 'link.txt'));
    expect((await search('needle')).text).toBe(ripgrep('needle', {}));
  });

  it('searches a symbolic link named as the target', async () => {
    await build({ 'plain.txt': lines('needle plain') });
    await symlink(join(root, 'plain.txt'), join(root, 'link.txt'));
    const actual = await search('needle', { path: 'link.txt' });
    expect(actual.text).toBe(ripgrep('needle', { path: 'link.txt' }));
    expect(actual.matches).toBe(1);
  });
});

describe('grepSearch limits, failures and cancellation', () => {
  it('stops after more than the limit and says it stopped', async () => {
    await build(BASE);
    const result = await grepSearch({ ...request('needle', {}, new NodeExecutionEnv({ cwd: root })), limit: 2 });
    expect(result.limited).toBe(true);
    expect(result.matches).toBeGreaterThan(2);
    const everything = await search('needle');
    expect(everything.limited).toBe(false);
  });

  it('is not limited when the matches fit the limit exactly', async () => {
    await build({ 'a.txt': lines('needle 1', 'needle 2') });
    const result = await grepSearch({ ...request('needle', {}, new NodeExecutionEnv({ cwd: root })), limit: 2 });
    expect(result.limited).toBe(false);
    expect(result.matches).toBe(2);
  });

  it('stops at the output byte cap and says it truncated', async () => {
    await build({ 'a.txt': lines(...Array.from({ length: 50 }, (_, index) => `needle ${index} ${'x'.repeat(40)}`)) });
    const result = await grepSearch({
      ...request('needle', {}, new NodeExecutionEnv({ cwd: root })),
      maxOutputBytes: 500,
    });
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.lines.join('\n'))).toBeLessThanOrEqual(500);
    expect(result.lines.length).toBeGreaterThan(0);
  });

  it('names files over the read limit instead of skipping them silently', async () => {
    await build({ 'big.txt': `needle ${'x'.repeat(200)}\n`, 'small.txt': lines('needle small') });
    const result = await grepSearch({
      ...request('needle', {}, new NodeExecutionEnv({ cwd: root })),
      maxFileBytes: 100,
    });
    expect(result.oversized).toEqual([join(root, 'big.txt')]);
    expect(result.lines).toEqual([`${join(root, 'small.txt')}:1:needle small`]);
  });

  it('reads listed ignore files together without changing precedence or opening later files', async () => {
    await build({
      '.gitignore': '*.txt',
      '.ignore': '*.txt',
      '.rgignore': '!a.txt',
      'a.txt': lines('needle', 'needle'),
      'z.ts': 'needle',
    });
    const filesystem = new NodeExecutionEnv({ cwd: root });
    const read = filesystem.readTextFile.bind(filesystem);
    const open = vi.spyOn(filesystem, 'openBinaryReader');
    let active = 0;
    let peak = 0;
    vi.spyOn(filesystem, 'readTextFile').mockImplementation(async (path, context) => {
      if (dirname(path) !== root) return read(path, context);
      peak = Math.max(++active, peak);
      try {
        return await read(path, context);
      } finally {
        active--;
      }
    });
    const result = await grepSearch({ ...request('needle', {}, filesystem), limit: 1 });
    expect(peak).toBe(3);
    expect(active).toBe(0);
    expect(result.limited).toBe(true);
    expect(open.mock.calls.map(([path]) => path)).toEqual([join(root, 'a.txt')]);
  });

  it('names a file it could not read and keeps searching the rest', async () => {
    await build({ 'bad.txt': lines('needle bad'), 'good.txt': lines('needle good') });
    const inner = new NodeExecutionEnv({ cwd: root });
    const filesystem = new Proxy(inner, {
      get(target, property, receiver) {
        if (property !== 'openBinaryReader') return Reflect.get(target, property, receiver);
        return async (path: string, ...rest: unknown[]) =>
          path.endsWith('bad.txt')
            ? {
                ok: false,
                error: Object.assign(new Error(`permission denied: ${path}`), { code: 'permission_denied' }),
              }
            : (target.openBinaryReader as (...args: unknown[]) => unknown)(path, ...rest);
      },
    }) as unknown as FileSystem;
    const result = await grepSearch(request('needle', {}, filesystem));
    expect(result.lines).toEqual([`${join(root, 'good.txt')}:1:needle good`]);
    expect(result.failures).toEqual([
      { path: join(root, 'bad.txt'), message: expect.stringContaining('permission denied') },
    ]);
  });

  it('names a directory it could not list and keeps searching the rest', async () => {
    await build({ 'locked/l.txt': lines('needle locked'), 'open/o.txt': lines('needle open') });
    const inner = new NodeExecutionEnv({ cwd: root });
    const filesystem = new Proxy(inner, {
      get(target, property, receiver) {
        if (property !== 'listDir') return Reflect.get(target, property, receiver);
        return async (path: string, ...rest: unknown[]) =>
          path.endsWith('locked')
            ? {
                ok: false,
                error: Object.assign(new Error(`permission denied: ${path}`), { code: 'permission_denied' }),
              }
            : (target.listDir as (...args: unknown[]) => unknown)(path, ...rest);
      },
    }) as unknown as FileSystem;
    const result = await grepSearch(request('needle', {}, filesystem));
    expect(result.lines).toEqual([`${join(root, 'open/o.txt')}:1:needle open`]);
    expect(result.failures.map((failure) => failure.path)).toEqual([join(root, 'locked')]);
  });

  it('fails when the target does not exist rather than reporting no matches', async () => {
    await expect(
      grepSearch(request('needle', { path: 'missing' }, new NodeExecutionEnv({ cwd: root }))),
    ).rejects.toThrow();
  });

  it('fails on a pattern that does not compile rather than reporting no matches', async () => {
    await build(BASE);
    await expect(grepSearch(request('needle(', {}, new NodeExecutionEnv({ cwd: root })))).rejects.toThrow(
      /regex parse error/u,
    );
  });

  it('rejects when cancelled before it starts and while it walks', async () => {
    await build(BASE);
    const before = new AbortController();
    before.abort();
    await expect(
      grepSearch({ ...request('needle', {}, new NodeExecutionEnv({ cwd: root })), signal: before.signal }),
    ).rejects.toThrow('Operation aborted');

    const during = new AbortController();
    const inner = new NodeExecutionEnv({ cwd: root });
    const filesystem = new Proxy(inner, {
      get(target, property, receiver) {
        if (property !== 'openBinaryReader') return Reflect.get(target, property, receiver);
        return (...args: unknown[]) => {
          during.abort();
          return (target.openBinaryReader as (...rest: unknown[]) => unknown)(...args);
        };
      },
    }) as unknown as FileSystem;
    await expect(grepSearch({ ...request('needle', {}, filesystem), signal: during.signal })).rejects.toThrow(
      'Operation aborted',
    );
  });
});
