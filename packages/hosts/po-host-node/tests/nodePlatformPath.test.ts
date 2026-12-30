import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Effect, Option, Path } from 'effect';
import { describe, expect, it } from 'vitest';

import { createNodePlatformBaseLayer } from '../src/services/nodePlatform';
import { nodePath } from '../src/services/nodePlatform/sync';

describe('Node host Path', () => {
  it('binds native operations and reports invalid URLs as typed failures', async () => {
    const service = await Effect.runPromise(Effect.provide(Path.Path, createNodePlatformBaseLayer()));
    expect(service.resolve).toBe(path.resolve);
    const failure = Effect.runSync(Effect.flip(service.fromFileUrl(new URL('https://example.org'))));
    expect(failure).toMatchObject({ module: 'Path', method: 'fromFileUrl' });
  });

  it.each([
    ['posix', '/work', '/work/a b/雪 #%.txt'],
    ['win32', 'C:\\work', 'C:\\work\\a b\\雪 #%.txt'],
    ['win32', '\\\\server\\share', '\\\\server\\share\\a b\\雪 #%.txt'],
  ] as const)('matches %s paths and file URLs under %s', (dialect, root, file) => {
    const native = path[dialect];
    const service = nodePath(native);
    expect(service.basename(file)).toBe(native.basename(file));
    expect(service.dirname(file)).toBe(native.dirname(file));
    expect(service.extname(file)).toBe(native.extname(file));
    expect(service.format(service.parse(file))).toBe(native.format(native.parse(file)));
    expect(service.isAbsolute(file)).toBe(native.isAbsolute(file));
    expect(service.resolveWithin(root, './a')).toEqual(Option.some(native.resolve(root, 'a')));
    expect(service.resolveWithin(root, '.')).toEqual(Option.some(native.resolve(root)));
    expect(service.resolveWithin(root, '')).toEqual(Option.some(native.resolve(root)));
    expect(service.sep).toBe(native.sep);
    expect(service.join(root, 'a', '..', 'b')).toBe(native.join(root, 'a', '..', 'b'));
    expect(service.normalize('a\\b/../c')).toBe(native.normalize('a\\b/../c'));
    expect(service.resolve(root, '../c')).toBe(native.resolve(root, '../c'));
    expect(service.relative(root, file)).toBe(native.relative(root, file));
    expect(service.parse(file)).toEqual(native.parse(file));
    const options = { windows: dialect === 'win32' };
    const url = pathToFileURL(file, options);
    expect(Effect.runSync(service.toFileUrl(file)).href).toBe(url.href);
    expect(Effect.runSync(service.fromFileUrl(url))).toBe(fileURLToPath(url, options));
  });

  it.each([
    ['posix', '/work', '../worker/a'],
    ['win32', 'C:\\work', '../worker\\a'],
    ['win32', 'C:\\work', 'c:relative'],
    ['win32', 'C:\\work', '\\\\?\\C:\\work\\a'],
  ] as const)('rejects %s escapes and rooted inputs under %s: %s', (dialect, root, input) => {
    expect(nodePath(path[dialect]).resolveWithin(root, input)).toEqual(Option.none());
  });

  it.each([
    ['posix', 'file://server/work'],
    ['posix', 'file:///work/a%2Fb'],
    ['win32', 'file:///C:/work/a%5Cb'],
    ['win32', 'file:///C:/work/a%2Fb'],
  ] as const)('preserves %s native file URL failures for %s', (dialect, href) => {
    const url = new URL(href);
    expect(() => fileURLToPath(url, { windows: dialect === 'win32' })).toThrow();
    const failure = Effect.runSync(Effect.flip(nodePath(path[dialect]).fromFileUrl(url)));
    expect(failure).toMatchObject({ module: 'Path', method: 'fromFileUrl' });
  });

  it.each(['C:\\work', '\\\\server\\share\\work'])('confines and round-trips %s', (root) => {
    const service = nodePath(path.win32);
    const file = `${root}\\a #.txt`;
    expect(service.resolveWithin(root, 'a #.txt')).toEqual(Option.some(file));
    expect(service.resolveWithin(root, '..\\outside')).toEqual(Option.none());
    expect(service.resolveWithin(root, 'D:\\outside')).toEqual(Option.none());
    const url = Effect.runSync(service.toFileUrl(file));
    expect(Effect.runSync(service.fromFileUrl(url))).toBe(file);
  });
});
