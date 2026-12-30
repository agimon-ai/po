import * as nativeFs from 'node:fs';
import * as nativeFsPromises from 'node:fs/promises';
import * as nativePath from 'node:path';
import { pathToFileURL } from 'node:url';

import { NodeExecutionEnv } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createFsModule } from '../../../src/services/fsModule';
import { FS_CONSTANTS } from '../../../src/services/fsModule/codec';
import { scriptPath, toPathModuleLike } from '../../../src/services/fsModule/platform';
import { createSessionPath } from '../../../src/services/fsModule/sessionPath';

interface PromisedFs {
  constants: typeof FS_CONSTANTS;
  readFile(path: unknown, options?: unknown): Promise<string | Uint8Array>;
  writeFile(path: unknown, data: unknown, options?: unknown): Promise<void>;
  utimes(path: unknown, atime: unknown, mtime: unknown): Promise<void>;
  appendFile(path: unknown, data: unknown, options?: unknown): Promise<void>;
  readdir(path: unknown, options?: unknown): Promise<unknown[]>;
  stat(path: unknown): Promise<{
    size: number;
    atimeMs: number;
    mtimeMs: number;
    mtime: Date;
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
    isBlockDevice(): boolean;
    isCharacterDevice(): boolean;
    isFIFO(): boolean;
    isSocket(): boolean;
  }>;
  lstat(path: unknown): Promise<{
    size: number;
    atimeMs: number;
    mtimeMs: number;
    mtime: Date;
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
    isBlockDevice(): boolean;
    isCharacterDevice(): boolean;
    isFIFO(): boolean;
    isSocket(): boolean;
  }>;
  mkdir(path: unknown, options?: unknown): Promise<string | undefined>;
  rm(path: unknown, options?: unknown): Promise<void>;
  unlink(path: unknown): Promise<void>;
  rename(from: unknown, to: unknown): Promise<void>;
  copyFile(from: unknown, to: unknown, mode?: number): Promise<void>;
  realpath(path: unknown): Promise<string>;
  access(path: unknown, mode?: number): Promise<void>;
}

async function captureCode(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn();
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

describe('stdlibConformance: createFsModule & createSessionPath vs native Node 24', () => {
  let root: string;
  let nativeDir: string;
  let diDir: string;
  let diFs: PromisedFs;

  beforeEach(async () => {
    const tmpBase = await nativeFsPromises.mkdtemp(nativePath.join(nativePath.resolve('/tmp'), 'po-stdlib-conf-'));
    root = await nativeFsPromises.realpath(tmpBase);
    nativeDir = nativePath.join(root, 'native');
    diDir = nativePath.join(root, 'di');
    await nativeFsPromises.mkdir(nativeDir);
    await nativeFsPromises.mkdir(diDir);

    const env = new NodeExecutionEnv({ cwd: diDir });
    const mod = createFsModule(env, diDir, new AbortController().signal, Effect.runPromiseExit) as {
      promises: PromisedFs;
    };
    diFs = mod.promises;
  });

  afterEach(async () => {
    await nativeFsPromises.rm(root, { recursive: true, force: true });
  });

  it('sets access and modification times like Node without rewriting file contents', async () => {
    const p = 'timestamps.txt';
    const reference = nativePath.join(nativeDir, p);
    await nativeFsPromises.writeFile(reference, 'original');
    await diFs.writeFile(p, 'original');
    const now = new Date(1700000000125);
    await diFs.utimes(p, now, now);
    const first = await diFs.stat(p);
    expect(first.atimeMs).toBe(now.getTime());
    expect(first.mtimeMs).toBe(now.getTime());
    await diFs.utimes(p, '1700000012', 1700000034.5);
    await nativeFsPromises.utimes(reference, '1700000012', 1700000034.5);
    const expected = await nativeFsPromises.stat(reference);
    expect(await diFs.stat(p)).toMatchObject({ atimeMs: expected.atimeMs, mtimeMs: expected.mtimeMs });
    await expect(diFs.utimes('missing', now, now)).rejects.toMatchObject({ code: 'ENOENT', syscall: 'utime' });
    await expect(diFs.utimes(p, {}, now)).rejects.toMatchObject({ code: 'ERR_INVALID_ARG_TYPE' });
    expect(await diFs.readFile(p, 'utf8')).toBe('original');
  });

  it('matches native PathLike handling (string, file: URL, Uint8Array, invalid URL/NUL)', async () => {
    await nativeFsPromises.writeFile(nativePath.join(nativeDir, 'p.txt'), 'ok', 'utf8');
    await diFs.writeFile('p.txt', 'ok', 'utf8');

    const nativeUrl = pathToFileURL(nativePath.join(nativeDir, 'p.txt'));
    const diUrl = pathToFileURL(nativePath.join(diDir, 'p.txt'));
    expect(await diFs.readFile(diUrl, 'utf8')).toBe(await nativeFsPromises.readFile(nativeUrl, 'utf8'));

    const nativeBufPath = Buffer.from(nativePath.join(nativeDir, 'p.txt'));
    const diBufPath = new TextEncoder().encode(nativePath.join(diDir, 'p.txt'));
    expect(await diFs.readFile(diBufPath, 'utf8')).toBe(await nativeFsPromises.readFile(nativeBufPath, 'utf8'));

    expect(await captureCode(() => diFs.readFile(new URL('https://example.com/a')))).toBe(
      await captureCode(() => nativeFsPromises.readFile(new URL('https://example.com/a'))),
    );
    expect(await captureCode(() => diFs.readFile('a\0b'))).toBe(
      await captureCode(() => nativeFsPromises.readFile('a\0b')),
    );
  });

  it('matches native encoding round-trips for utf8, latin1, ascii, hex, base64, base64url, utf16le, and raw bytes', async () => {
    const sample = new Uint8Array([0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0xc3, 0xa9, 0x00, 0xff]);
    await nativeFsPromises.writeFile(nativePath.join(nativeDir, 'bin.dat'), sample);
    await diFs.writeFile('bin.dat', sample);

    const rawNative = new Uint8Array(await nativeFsPromises.readFile(nativePath.join(nativeDir, 'bin.dat')));
    const rawDi = (await diFs.readFile('bin.dat')) as Uint8Array;
    expect(Array.from(rawDi)).toEqual(Array.from(rawNative));

    for (const enc of ['utf8', 'latin1', 'binary', 'ascii', 'hex', 'base64', 'base64url', 'utf16le'] as const) {
      const nVal = await nativeFsPromises.readFile(nativePath.join(nativeDir, 'bin.dat'), enc);
      const dVal = await diFs.readFile('bin.dat', enc);
      expect(dVal, `readFile encoding ${enc}`).toBe(nVal);

      await nativeFsPromises.writeFile(nativePath.join(nativeDir, `w-${enc}.dat`), nVal, enc);
      await diFs.writeFile(`w-${enc}.dat`, dVal, enc);
      const nBytes = Array.from(await nativeFsPromises.readFile(nativePath.join(nativeDir, `w-${enc}.dat`)));
      const dBytes = Array.from((await diFs.readFile(`w-${enc}.dat`)) as Uint8Array);
      expect(dBytes, `writeFile encoding ${enc}`).toEqual(nBytes);
    }

    expect(await captureCode(() => diFs.readFile('bin.dat', 'invalid-enc'))).toBe(
      await captureCode(() =>
        nativeFsPromises.readFile(nativePath.join(nativeDir, 'bin.dat'), 'invalid-enc' as BufferEncoding),
      ),
    );
  });

  it('matches native stat vs lstat on symlinks and dangling symlinks', async () => {
    await nativeFsPromises.writeFile(nativePath.join(nativeDir, 'target.txt'), 'hello');
    await nativeFsPromises.symlink(nativePath.join(nativeDir, 'target.txt'), nativePath.join(nativeDir, 'link.txt'));
    await nativeFsPromises.symlink(
      nativePath.join(nativeDir, 'missing.txt'),
      nativePath.join(nativeDir, 'dangling.txt'),
    );

    await diFs.writeFile('target.txt', 'hello');
    await nativeFsPromises.symlink(nativePath.join(diDir, 'target.txt'), nativePath.join(diDir, 'link.txt'));
    await nativeFsPromises.symlink(nativePath.join(diDir, 'missing.txt'), nativePath.join(diDir, 'dangling.txt'));

    const nStat = await nativeFsPromises.stat(nativePath.join(nativeDir, 'link.txt'));
    const dStat = await diFs.stat('link.txt');
    expect([dStat.isFile(), dStat.isDirectory(), dStat.isSymbolicLink(), dStat.size]).toEqual([
      nStat.isFile(),
      nStat.isDirectory(),
      nStat.isSymbolicLink(),
      nStat.size,
    ]);

    const nLstat = await nativeFsPromises.lstat(nativePath.join(nativeDir, 'link.txt'));
    const dLstat = await diFs.lstat('link.txt');
    expect([dLstat.isFile(), dLstat.isDirectory(), dLstat.isSymbolicLink()]).toEqual([
      nLstat.isFile(),
      nLstat.isDirectory(),
      nLstat.isSymbolicLink(),
    ]);

    expect(await captureCode(() => diFs.stat('dangling.txt'))).toBe(
      await captureCode(() => nativeFsPromises.stat(nativePath.join(nativeDir, 'dangling.txt'))),
    );
    expect((await diFs.lstat('dangling.txt')).isSymbolicLink()).toBe(true);
  });

  it('matches native readdir (withFileTypes and recursive), mkdir, copyFile COPYFILE_EXCL, unlink, rm, and access', async () => {
    const nCreated = await nativeFsPromises.mkdir(nativePath.join(nativeDir, 'a/b'), { recursive: true });
    const dCreated = await diFs.mkdir('a/b', { recursive: true });
    expect(dCreated).toBe(nativePath.join(diDir, 'a'));
    expect(nCreated).toBe(nativePath.join(nativeDir, 'a'));

    await nativeFsPromises.writeFile(nativePath.join(nativeDir, 'a/b/f.txt'), '1');
    await diFs.writeFile('a/b/f.txt', '1');

    const nRec = (await nativeFsPromises.readdir(nativePath.join(nativeDir, 'a'), { recursive: true })).sort();
    const dRec = ((await diFs.readdir('a', { recursive: true })) as string[]).sort();
    expect(dRec).toEqual(nRec);

    const nDirents = await nativeFsPromises.readdir(nativePath.join(nativeDir, 'a'), { withFileTypes: true });
    const dDirents = (await diFs.readdir('a', { withFileTypes: true })) as Array<{
      name: string;
      parentPath: string;
      isDirectory(): boolean;
    }>;
    expect(dDirents.map((d) => [d.name, d.isDirectory()])).toEqual(nDirents.map((d) => [d.name, d.isDirectory()]));
    expect(dDirents[0]?.parentPath).toBe(nativePath.join(diDir, 'a'));

    // Exclusive write & copyFile
    expect(await captureCode(() => diFs.writeFile('a/b/f.txt', '2', { flag: 'wx' }))).toBe(
      await captureCode(() => nativeFsPromises.writeFile(nativePath.join(nativeDir, 'a/b/f.txt'), '2', { flag: 'wx' })),
    );
    await diFs.copyFile('a/b/f.txt', 'a/b/copy.txt', FS_CONSTANTS.COPYFILE_EXCL);
    expect(await captureCode(() => diFs.copyFile('a/b/f.txt', 'a/b/copy.txt', FS_CONSTANTS.COPYFILE_EXCL))).toBe(
      await captureCode(() =>
        nativeFsPromises.copyFile(
          nativePath.join(nativeDir, 'a/b/f.txt'),
          nativePath.join(nativeDir, 'a/b/f.txt'),
          nativeFs.constants.COPYFILE_EXCL,
        ),
      ),
    );

    // access
    await expect(diFs.access('a/b/f.txt', FS_CONSTANTS.R_OK)).resolves.toBeUndefined();
    expect(await captureCode(() => diFs.access('missing.txt', FS_CONSTANTS.F_OK))).toBe('ENOENT');

    // unlink on directory fails with EISDIR or EPERM
    const unlinkDirCode = await captureCode(() => diFs.unlink('a/b'));
    expect(['EISDIR', 'EPERM']).toContain(unlinkDirCode);

    // non-empty rm without recursive fails with ENOTEMPTY or EISDIR
    const rmDirCode = await captureCode(() => diFs.rm('a'));
    expect(['ENOTEMPTY', 'EISDIR', 'ERR_FS_EISDIR']).toContain(rmDirCode);

    // unlink file & recursive rm succeed
    await diFs.unlink('a/b/copy.txt');
    await diFs.rm('a', { recursive: true });
    expect(await captureCode(() => diFs.stat('a'))).toBe('ENOENT');
  });

  it('respects caller AbortSignal on readFile and writeFile', async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await captureCode(() => diFs.readFile('any.txt', { signal: controller.signal }))).toBe('ABORT_ERR');
    expect(await captureCode(() => diFs.writeFile('any.txt', 'x', { signal: controller.signal }))).toBe('ABORT_ERR');
  });

  it('anchors createSessionPath resolve and relative to session cwd instead of process.cwd()', () => {
    const sessionCwd = '/virtual/session/workspace';
    const sessionPath = createSessionPath(nativePath, sessionCwd);
    expect(sessionPath.resolve()).toBe(sessionCwd);
    expect(sessionPath.resolve('src', 'index.ts')).toBe('/virtual/session/workspace/src/index.ts');
    expect(sessionPath.resolve('/abs/file.ts')).toBe('/abs/file.ts');
    expect(sessionPath.relative('/virtual/session/workspace', 'src/a.ts')).toBe('src/a.ts');
    expect(sessionPath.relative('src', '/virtual/session/workspace/docs')).toBe('../docs');
    expect(sessionPath.posix.resolve('sub')).toBe('/virtual/session/workspace/sub');
    expect(sessionPath.join('a', 'b')).toBe(nativePath.join('a', 'b'));
  });

  it('preserves full node:path semantics and adapts Windows-only Path.Path with POSIX sub-module', () => {
    expect(scriptPath.delimiter).toBe(':');
    expect(scriptPath.posix).toBe(scriptPath);
    expect(toPathModuleLike(nativePath)).toBe(nativePath);
    const winOnly = {
      ...nativePath.win32,
      delimiter: undefined,
      posix: undefined,
      win32: undefined,
    } as unknown as Parameters<typeof toPathModuleLike>[0];
    const adapted = toPathModuleLike(winOnly);
    expect(adapted.sep).toBe('\\');
    expect(adapted.delimiter).toBe(';');
    expect(adapted.posix).toBe(scriptPath);
    expect(adapted.posix!.resolve('/a', 'b')).toBe('/a/b');
    expect(adapted.join('C:\\repo', 'src', 'a.ts')).toBe('C:\\repo\\src\\a.ts');
    const injectedPosix = { ...nativePath.posix };
    expect(toPathModuleLike(winOnly, injectedPosix).posix).toBe(injectedPosix);
  });

  it('matches node:path.posix semantics for the portable fallback scriptPath', () => {
    for (const input of ['', '.', '..', 'a/./b/../c', '/a//b/', 'a/b/', '/../../x', '../a/b']) {
      expect(scriptPath.normalize(input)).toBe(nativePath.posix.normalize(input));
      expect(scriptPath.isAbsolute(input)).toBe(nativePath.posix.isAbsolute(input));
      expect(scriptPath.dirname(input)).toBe(nativePath.posix.dirname(input));
      expect(scriptPath.basename(input)).toBe(nativePath.posix.basename(input));
      expect(scriptPath.extname(input)).toBe(nativePath.posix.extname(input));
    }
    expect(scriptPath.basename('/a/b.ts', '.ts')).toBe(nativePath.posix.basename('/a/b.ts', '.ts'));
    expect(scriptPath.basename('/a/b.ts', '.js')).toBe(nativePath.posix.basename('/a/b.ts', '.js'));
    expect(scriptPath.join('a', '', 'b', '..', 'c')).toBe(nativePath.posix.join('a', '', 'b', '..', 'c'));
    expect(scriptPath.join()).toBe(nativePath.posix.join());
    expect(scriptPath.resolve('/a/b', '../c')).toBe(nativePath.posix.resolve('/a/b', '../c'));
    expect(scriptPath.resolve('a', 'b')).toBe(nativePath.posix.resolve('/', 'a', 'b'));
    const session = createSessionPath(scriptPath, '/workspace');
    expect(session.resolve('a', 'b')).toBe(nativePath.posix.resolve('/workspace', 'a', 'b'));
    expect(scriptPath.relative('/a/b', '/a/c')).toBe(nativePath.posix.relative('/a/b', '/a/c'));
    expect(scriptPath.relative('/a/b', '/a/b')).toBe(nativePath.posix.relative('/a/b', '/a/b'));
    expect(scriptPath.relative('/a/b', '/a/b/c')).toBe(nativePath.posix.relative('/a/b', '/a/b/c'));
    expect(scriptPath.relative('/a/b/c', '/a')).toBe(nativePath.posix.relative('/a/b/c', '/a'));
  });
});
