import * as native from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  createStandardFileSystem,
  type StandardBufferEncoding,
  type StandardDirent,
  type StandardFileSystem,
} from '@agimon-ai/po-agent/env';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { err, FileError, ok, type FileInfo, type FileSystem } from '@agimon-ai/po-contract/env';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NodeExecutionEnv } from '../src/services/envNode';

describe('createStandardFileSystem against node:fs/promises', () => {
  let root: string;
  let file: string;
  let reference: string;
  let fs: StandardFileSystem;

  beforeEach(async () => {
    root = await native.mkdtemp(path.join(tmpdir(), 'po-standard-fs-'));
    file = path.join(root, 'actual');
    reference = path.join(root, 'reference');
    fs = createStandardFileSystem(new NodeExecutionEnv({ cwd: root }), BACKGROUND_CONTEXT, {
      resolvePath: path.resolve,
    });
  });
  afterEach(async () => {
    await native.rm(root, { recursive: true, force: true });
  });

  const encodings: [StandardBufferEncoding, string][] = [
    ['utf8', '\uFEFFhello 🌍'],
    ['utf-8', 'café'],
    ['latin1', 'ßÿ'],
    ['binary', 'é'],
    ['ascii', 'Aÿ'],
    ['base64', '+/8='],
    ['base64url', '-_8'],
    ['base64', 'YQ==Yg=='],
    ['hex', '00ff7aZ1'],
    ['utf16le', 'A🌍'],
    ['ucs2', '雪'],
    ['ucs-2', 'AB'],
  ];
  it.each(encodings)('matches %s writes and reads for %j', async (encoding, text) => {
    await native.writeFile(reference, text, encoding);
    await fs.writeFile(file, text, encoding);
    const bytes = await native.readFile(reference);
    expect(await native.readFile(file)).toEqual(bytes);
    expect(await fs.readFile(file)).toEqual(bytes);
    expect(await fs.readFile(file, { encoding, flag: 'r' })).toBe(
      await native.readFile(reference, { encoding, flag: 'r' }),
    );
  });

  it.each(['w', 'a', 'r+', 'wx', 'ax'])('matches writeFile flag %s', async (flag) => {
    if (!flag.endsWith('x')) {
      await native.writeFile(reference, 'original');
      await native.writeFile(file, 'original');
    }
    await native.writeFile(reference, 'new', { flag });
    await fs.writeFile(file, 'new', { flag });
    expect(await native.readFile(file)).toEqual(await native.readFile(reference));
  });

  it('matches appendFile defaults and overrides', async () => {
    for (const options of [{ flag: 'a' }, undefined, { flag: 'w' }]) {
      await native.appendFile(reference, '!', options);
      await fs.appendFile(file, '!', options);
      expect(await native.readFile(file)).toEqual(await native.readFile(reference));
    }
  });

  it('matches native file and directory error codes', async () => {
    await native.writeFile(file, 'original');
    for (const api of [native, fs]) {
      await expect(api.readFile(reference)).rejects.toMatchObject({ code: 'ENOENT', path: reference });
      await expect(api.writeFile(file, 'changed', { flag: 'wx' })).rejects.toMatchObject({ code: 'EEXIST' });
      await expect(api.readFile(root)).rejects.toMatchObject({ code: 'EISDIR' });
    }
    await expect(native.readdir(file)).rejects.toMatchObject({ code: 'ENOTDIR' });
    await expect(fs.readdir(file)).rejects.toMatchObject({ code: 'ENOTDIR' });
    expect(await native.readFile(file, 'utf8')).toBe('original');
  });

  it.skipIf(process.platform === 'win32')('matches ENOTEMPTY replacing a non-empty directory', async () => {
    await native.mkdir(reference);
    await native.mkdir(file);
    await native.writeFile(path.join(file, 'child'), 'original');
    for (const api of [native, fs]) {
      await expect(api.rename(reference, file)).rejects.toMatchObject({
        code: 'ENOTEMPTY',
        path: reference,
        dest: file,
      });
    }
  });

  it('matches pre-aborted reads and writes without changing the file', async () => {
    await native.writeFile(file, 'original');
    const signal = AbortSignal.abort(new Error('cancelled'));
    const failure = { code: 'ABORT_ERR', name: 'AbortError', cause: signal.reason };
    for (const api of [native, fs]) {
      await expect(api.readFile(file, { signal })).rejects.toMatchObject(failure);
      await expect(api.writeFile(file, 'changed', { signal })).rejects.toMatchObject(failure);
      await expect(api.appendFile(file, 'changed', { signal })).rejects.toMatchObject(failure);
      expect(await native.readFile(file, 'utf8')).toBe('original');
    }
  });

  it('rejects unsupported options before creating, truncating, appending or removing', async () => {
    await native.writeFile(file, 'original');
    const unsupported = { code: 'ENOTSUP' };
    await expect(fs.readFile(reference, { flag: 'a' })).rejects.toMatchObject(unsupported);
    await expect(fs.readFile(file, { flag: 'w' })).rejects.toMatchObject(unsupported);
    await expect(fs.writeFile(file, 'changed', { flush: true })).rejects.toMatchObject(unsupported);
    await expect(fs.appendFile(file, 'changed', { flush: true })).rejects.toMatchObject(unsupported);
    await expect(fs.rm(root, { recursive: true, maxRetries: 1 })).rejects.toMatchObject(unsupported);
    expect(await native.readdir(root)).toEqual(['actual']);
    expect(await native.readFile(file, 'utf8')).toBe('original');
  });

  it('matches native recursive mkdir return values and errors', async () => {
    const refNested = path.join(reference, 'a', 'b');
    const actualNested = path.join(file, 'a', 'b');
    const refCreated = await native.mkdir(refNested, { recursive: true });
    const actualCreated = await fs.mkdir(actualNested, { recursive: true });
    expect(actualCreated).toBe(refCreated?.replace(reference, file));
    expect(await fs.mkdir(actualNested, { recursive: true })).toBe(await native.mkdir(refNested, { recursive: true }));

    const refTrail = path.join(reference, 'p', 'q') + path.sep;
    const actualTrail = path.join(file, 'p', 'q') + path.sep;
    expect(await fs.mkdir(actualTrail, { recursive: true })).toBe(
      (await native.mkdir(refTrail, { recursive: true }))?.replace(reference, file),
    );

    const blocker = path.join(root, 'blocker');
    await native.writeFile(blocker, 'data');
    for (const api of [native, fs]) {
      await expect(api.mkdir(blocker, { recursive: true })).rejects.toMatchObject({
        code: 'EEXIST',
        syscall: 'mkdir',
        path: blocker,
      });
      await expect(api.mkdir(path.join(blocker, 'sub', 'leaf'), { recursive: true })).rejects.toMatchObject({
        code: 'ENOTDIR',
        syscall: 'mkdir',
        path: path.join(blocker, 'sub', 'leaf'),
      });
    }
  });

  it('matches native recursive readdir output and dirent parent paths', async () => {
    const refSub = path.join(reference, 'sub', 'nested');
    const actualSub = path.join(file, 'sub', 'nested');
    await native.mkdir(refSub, { recursive: true });
    await native.mkdir(actualSub, { recursive: true });
    await native.writeFile(path.join(refSub, 'leaf.txt'), 'leaf');
    await native.writeFile(path.join(actualSub, 'leaf.txt'), 'leaf');

    const refNames = (await native.readdir(reference, { recursive: true })).sort((a, b) => a.localeCompare(b));
    const actualNames = ((await fs.readdir(file, { recursive: true })) as string[]).sort((a, b) => a.localeCompare(b));
    expect(actualNames).toEqual(refNames);

    const refEntries = (await native.readdir(reference, { recursive: true, withFileTypes: true }))
      .map((entry) => ({ name: entry.name, parentPath: entry.parentPath.replace(reference, file) }))
      .sort((a, b) => a.parentPath.localeCompare(b.parentPath) || a.name.localeCompare(b.name));
    const actualEntries = ((await fs.readdir(file, { recursive: true, withFileTypes: true })) as StandardDirent[])
      .map((entry) => ({ name: entry.name, parentPath: entry.parentPath }))
      .sort((a, b) => a.parentPath.localeCompare(b.parentPath) || a.name.localeCompare(b.name));
    expect(actualEntries).toEqual(refEntries);
  });
});

describe('createStandardFileSystem recursive mkdir/readdir path and error semantics', () => {
  function stubFs(overrides: Partial<FileSystem>): FileSystem {
    return {
      cwd: 'C:\\work',
      ...overrides,
    } as unknown as FileSystem;
  }

  it.each([
    {
      name: 'Windows drive path',
      target: 'C:\\work\\a\\b\\c',
      existing: new Set(['C:\\work']),
      expectedFirst: 'C:\\work\\a',
      expectedVisited: ['C:\\work\\a\\b\\c', 'C:\\work\\a\\b', 'C:\\work\\a', 'C:\\work'],
    },
    {
      name: 'Windows drive path with trailing backslash',
      target: 'C:\\work\\a\\b\\',
      existing: new Set(['C:\\work']),
      expectedFirst: 'C:\\work\\a',
      expectedVisited: ['C:\\work\\a\\b', 'C:\\work\\a', 'C:\\work'],
    },
    {
      name: 'Windows drive root',
      target: 'C:\\',
      existing: new Set<string>(),
      expectedFirst: undefined,
      expectedVisited: [],
    },
    {
      name: 'Windows UNC path',
      target: '\\\\server\\share\\a\\b\\c',
      existing: new Set(['\\\\server\\share\\a']),
      expectedFirst: '\\\\server\\share\\a\\b',
      expectedVisited: ['\\\\server\\share\\a\\b\\c', '\\\\server\\share\\a\\b', '\\\\server\\share\\a'],
    },
    {
      name: 'Windows extended-length drive path',
      target: '\\\\?\\C:\\a\\b\\c',
      existing: new Set(['\\\\?\\C:\\a']),
      expectedFirst: '\\\\?\\C:\\a\\b',
      expectedVisited: ['\\\\?\\C:\\a\\b\\c', '\\\\?\\C:\\a\\b', '\\\\?\\C:\\a'],
    },
    {
      name: 'Windows extended-length UNC path',
      target: '\\\\?\\UNC\\server\\share\\a\\b',
      existing: new Set<string>(),
      expectedFirst: '\\\\?\\UNC\\server\\share\\a',
      expectedVisited: ['\\\\?\\UNC\\server\\share\\a\\b', '\\\\?\\UNC\\server\\share\\a'],
    },
  ])('handles recursive mkdir for $name', async ({ target, existing, expectedFirst, expectedVisited }) => {
    const visited: string[] = [];
    const createDir = vi.fn<FileSystem['createDir']>(async () => ok(undefined));
    const winFs = createStandardFileSystem(
      stubFs({
        exists: async (p) => {
          visited.push(p);
          return ok(existing.has(p));
        },
        createDir,
      }),
      BACKGROUND_CONTEXT,
      { resolvePath: (_base, p) => p },
    );
    expect(await winFs.mkdir(target, { recursive: true })).toBe(expectedFirst);
    expect(visited).toEqual(expectedVisited);
    expect(createDir).toHaveBeenCalledWith(target, { recursive: true, mode: undefined }, BACKGROUND_CONTEXT);
  });

  it('uses backslash separators for recursive readdir on Windows paths', async () => {
    const tree: Record<string, FileInfo[]> = {
      'C:\\work': [{ name: 'sub', path: 'C:\\work\\sub', kind: 'directory', size: 0, mtimeMs: 0 }],
      'C:\\work\\sub': [
        { name: 'nested', path: 'C:\\work\\sub\\nested', kind: 'directory', size: 0, mtimeMs: 0 },
        { name: 'child.txt', path: 'C:\\work\\sub\\child.txt', kind: 'file', size: 1, mtimeMs: 0 },
      ],
      'C:\\work\\sub\\nested': [
        { name: 'leaf.txt', path: 'C:\\work\\sub\\nested\\leaf.txt', kind: 'file', size: 1, mtimeMs: 0 },
      ],
    };
    const winFs = createStandardFileSystem(
      stubFs({
        listDir: async (p) => ok(tree[p] ?? []),
      }),
      BACKGROUND_CONTEXT,
      { resolvePath: path.win32.resolve },
    );
    expect(await winFs.readdir('C:\\work', { recursive: true })).toEqual([
      'sub',
      'sub\\nested',
      'sub\\nested\\leaf.txt',
      'sub\\child.txt',
    ]);
  });

  it('keeps forward slash separators on POSIX paths containing backslashes', async () => {
    const rootDir = '/tmp/a\\b';
    const tree: Record<string, FileInfo[]> = {
      [rootDir]: [{ name: 'sub', path: `${rootDir}/sub`, kind: 'directory', size: 0, mtimeMs: 0 }],
      [`${rootDir}/sub`]: [{ name: 'leaf.txt', path: `${rootDir}/sub/leaf.txt`, kind: 'file', size: 1, mtimeMs: 0 }],
    };
    const visited: string[] = [];
    const posixFs = createStandardFileSystem(
      stubFs({
        cwd: '/tmp',
        exists: async (p) => {
          visited.push(p);
          return ok(p === '/tmp');
        },
        createDir: async () => ok(undefined),
        listDir: async (p) => ok(tree[p] ?? []),
      }),
      BACKGROUND_CONTEXT,
      { resolvePath: path.posix.resolve },
    );
    expect(await posixFs.mkdir(`${rootDir}/c`, { recursive: true })).toBe(rootDir);
    expect(visited).toEqual([`${rootDir}/c`, rootDir, '/tmp']);
    expect(await posixFs.readdir(rootDir, { recursive: true })).toEqual(['sub', 'sub/leaf.txt']);
  });

  it.each([
    {
      name: 'permission_denied',
      error: new FileError({ code: 'permission_denied', nativeCode: 'EACCES', message: 'EACCES: permission denied' }),
      expectedCode: 'EACCES',
    },
    {
      name: 'aborted',
      error: new FileError({ code: 'aborted', message: 'The operation was aborted' }),
      expectedCode: 'ABORT_ERR',
    },
  ])(
    'propagates fs.exists $name error during recursive mkdir without calling createDir',
    async ({ error, expectedCode }) => {
      const createDir = vi.fn<FileSystem['createDir']>(async () => ok(undefined));
      const exists = vi.fn<FileSystem['exists']>(async () => err(error));
      const api = createStandardFileSystem(stubFs({ cwd: '/tmp', exists, createDir }), BACKGROUND_CONTEXT, {
        resolvePath: path.posix.resolve,
      });
      await expect(api.mkdir('/tmp/a/b', { recursive: true })).rejects.toMatchObject({
        code: expectedCode,
        syscall: 'mkdir',
        path: '/tmp/a/b',
      });
      expect(exists).toHaveBeenCalledTimes(1);
      expect(createDir).not.toHaveBeenCalled();
    },
  );
});
