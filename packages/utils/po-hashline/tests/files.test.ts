import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import nativePaths, { join, resolve, sep, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import {
  computeFileTag,
  decodeUtf8,
  displayPath,
  isWritableFile,
  resolveInputPath,
  resolveReadInputPath,
} from '../src/services/files';

const encoder = new TextEncoder();
const temporaryDirectories: string[] = [];
const nodeCrypto = { sha256Sync: (bytes: Uint8Array) => createHash('sha256').update(bytes).digest() };
const nodeHome = { homeDirectory: homedir() };
const nodeAccess = async (path: string, mode = constants.F_OK) =>
  access(path, mode).then(
    () => true,
    () => false,
  );
const nodeExists = async (path: string) => nodeAccess(path, constants.F_OK);

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('hashline file helpers', () => {
  it('computes stable exact-byte SHA-256 tags', () => {
    expect(computeFileTag(encoder.encode('hello'), nodeCrypto)).toBe('LPJNul-w');
    expect(computeFileTag(encoder.encode('hello\n'), nodeCrypto)).not.toBe(
      computeFileTag(encoder.encode('hello'), nodeCrypto),
    );
    expect(() => computeFileTag(encoder.encode('hello'), {})).toThrow('sha256Sync');
  });

  it('decodes valid UTF-8 strictly and preserves the original cause on failure', () => {
    expect(decodeUtf8(encoder.encode('héllo'), 'valid.txt')).toBe('héllo');

    let failure: unknown;
    try {
      decodeUtf8(Uint8Array.from([0x80]), 'binary.txt');
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ message: expect.stringContaining('binary.txt'), cause: expect.any(Error) });
  });

  it('reports whether an existing path is writable', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'po-hashline-writable-'));
    temporaryDirectories.push(directory);
    const path = join(directory, 'writable.txt');
    await writeFile(path, 'content');

    await expect(isWritableFile(path, nodeAccess)).resolves.toBe(true);
    await expect(isWritableFile(join(directory, 'missing.txt'), nodeAccess)).resolves.toBe(false);
    await expect(isWritableFile(path, async () => ({ ok: false, error: { code: 'not_supported' } }))).resolves.toBe(
      true,
    );
    await expect(
      isWritableFile(path, async () => {
        throw new Error('boom');
      }),
    ).resolves.toBe(false);
  });

  it('resolves relative, absolute, and home-relative inputs', () => {
    expect(resolveInputPath('src/a.ts', '/repo', nativePaths, nodeHome)).toBe(resolve('/repo', 'src/a.ts'));
    expect(resolveInputPath('/tmp/a.ts', '/repo', nativePaths, nodeHome)).toBe(resolve('/tmp/a.ts'));
    expect(resolveInputPath('~', '/repo', nativePaths, nodeHome)).toBe(homedir());
    expect(resolveInputPath(`~${sep}a.ts`, '/repo', nativePaths, nodeHome)).toBe(resolve(homedir(), 'a.ts'));
    expect(() => resolveInputPath('~', '/repo', nativePaths)).toThrow('homeDirectory');
    expect(() => resolveInputPath(`~${sep}a.ts`, '/repo', nativePaths)).toThrow('homeDirectory');
  });

  it('matches Pi normalization for at prefixes, Unicode spaces, and file URLs', () => {
    expect(resolveInputPath('@src/a.ts', '/repo', nativePaths, nodeHome)).toBe(resolve('/repo', 'src/a.ts'));
    expect(resolveInputPath('space\u00a0name/a.ts', '/repo', nativePaths, nodeHome)).toBe(
      resolve('/repo', 'space name/a.ts'),
    );
    expect(resolveInputPath(pathToFileURL('/tmp/a.ts').href, '/repo', nativePaths, nodeHome)).toBe(
      resolve('/tmp/a.ts'),
    );
  });

  it('uses the injected Windows dialect for shell paths, file URLs and display paths', () => {
    const root = 'C:\\repo';
    expect(resolveInputPath('/mnt/d/src/a.ts', root, win32)).toBe('D:\\src\\a.ts');
    expect(resolveInputPath('file:///C:/repo/a%20b.ts', root, win32)).toBe('C:\\repo\\a b.ts');
    expect(resolveInputPath('file://server/share/a.ts', root, win32)).toBe('\\\\server\\share\\a.ts');
    expect(() => resolveInputPath('file:///C:/a%5Cb', root, win32)).toThrow();
    expect(displayPath('C:\\repo\\src\\a.ts', root, win32)).toBe('src/a.ts');
    expect(displayPath('D:\\src\\a.ts', root, win32)).toBe('D:/src/a.ts');
  });

  it('rejects encoded file URL separators', () => {
    expect(() => resolveInputPath('file:///C:/a%2Fb', '/repo', nativePaths)).toThrow();
  });

  it('matches Pi read fallbacks for curly quotes', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'po-hashline-files-'));
    temporaryDirectories.push(directory);
    const path = join(directory, 'capture’s.txt');
    await writeFile(path, 'content');

    await expect(
      resolveReadInputPath("capture's.txt", directory, nativePaths, { ...nodeHome, exists: nodeExists }),
    ).resolves.toBe(path);
  });

  it('uses portable relative paths inside cwd and absolute paths outside it', () => {
    expect(displayPath(resolve('/repo', 'src/a.ts'), '/repo', nativePaths)).toBe('src/a.ts');
    expect(displayPath('/tmp/a.ts', '/repo', nativePaths)).toBe('/tmp/a.ts');
    expect(displayPath(resolve('/repo', '~', 'a.ts'), '/repo', nativePaths)).toBe('./~/a.ts');
  });
});
