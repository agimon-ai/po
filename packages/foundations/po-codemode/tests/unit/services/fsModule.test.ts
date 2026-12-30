import type { FileSystem } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';

import { createFsModule, FS_SYNC_METHOD_NAMES } from '../../../src/services/fsModule';
import { FS_CONSTANTS } from '../../../src/services/fsModule/codec';

it('keeps bytes out of hooks, honors validated patches and forwards notes in order', async () => {
  const writeFile = vi.fn(async () => ({ ok: true, value: undefined }));
  const note = vi.fn();
  const files = createFsModule(
    { writeFile } as unknown as FileSystem,
    '/repo',
    new AbortController().signal,
    Effect.runPromiseExit,
    {
      operation: async (call, perform) => {
        expect(call.args).toEqual(['/repo/draft', 3]);
        expect(() => call.validateArgs!(['other', 4])).toThrow(/byte count/u);
        const value = await perform(['other', 3]);
        expect(writeFile).toHaveBeenCalledWith('/repo/other', '€', expect.anything());
        return { value, notes: ['before', 'after'] };
      },
      note,
    },
  ) as { writeFileSync(path: string, data: string): Promise<void> };
  await files.writeFileSync('draft', '€');
  expect(note.mock.calls).toEqual([['before'], ['after']]);
});

it('does not start a copy write after cancellation during the read', async () => {
  const controller = new AbortController();
  const writeFile = vi.fn();
  const readBinaryFile = async () => {
    controller.abort(new Error('cancelled'));
    return { ok: true, value: new Uint8Array() };
  };
  const files = createFsModule(
    { readBinaryFile, writeFile } as unknown as FileSystem,
    '/repo',
    controller.signal,
    Effect.runPromiseExit,
  ) as {
    copyFile(from: string, to: string): Promise<void>;
  };
  await expect(files.copyFile('a', 'b')).rejects.toThrow('cancelled');
  expect(writeFile).not.toHaveBeenCalled();
});

it('exports exact FS_SYNC_METHOD_NAMES parity and omits exists from fs.promises', () => {
  const mod = createFsModule(
    {} as unknown as FileSystem,
    '/repo',
    new AbortController().signal,
    Effect.runPromiseExit,
  ) as Record<string, unknown> & { promises: Record<string, unknown>; constants: Record<string, number> };
  const syncKeys = Object.keys(mod)
    .filter((key) => key.endsWith('Sync'))
    .sort();
  expect(syncKeys).toEqual([...FS_SYNC_METHOD_NAMES].sort());
  expect('exists' in mod.promises).toBe(false);
  expect(typeof mod.exists).toBe('function');
  expect(typeof mod.existsSync).toBe('function');
  expect(mod.constants).toEqual(FS_CONSTANTS);
  expect(mod.promises.constants).toEqual(FS_CONSTANTS);
});

it('supports callback overloads on node:fs and emits deduplicated notes for callback-less calls', async () => {
  const note = vi.fn();
  const readTextFile = vi.fn(async () => ({ ok: true, value: 'hello' }));
  const exists = vi.fn(async () => ({ ok: true, value: true }));
  const mod = createFsModule(
    { readTextFile, exists } as unknown as FileSystem,
    '/repo',
    new AbortController().signal,
    Effect.runPromiseExit,
    { note },
  ) as {
    readFile: (...args: unknown[]) => unknown;
    exists: (...args: unknown[]) => unknown;
    readFileSync: (path: string, encoding: string) => Promise<string>;
    promises: { readFile: (path: string, encoding: string) => Promise<string> };
  };

  // Callback overload returns undefined and invokes callback(null, data)
  const cbResult = await new Promise<{ ret: unknown; err: unknown; data: unknown }>((resolve) => {
    const ret = mod.readFile('a.txt', 'utf8', (err: unknown, data: unknown) => resolve({ ret, err, data }));
  });
  expect(cbResult.ret).toBeUndefined();
  expect(cbResult.err).toBeNull();
  expect(cbResult.data).toBe('hello');
  expect(note).not.toHaveBeenCalled();

  // Legacy fs.exists(path, cb) invokes cb(boolean)
  const existsVal = await new Promise<boolean>((resolve) => {
    const ret = mod.exists('a.txt', (present: boolean) => resolve(present));
    expect(ret).toBeUndefined();
  });
  expect(existsVal).toBe(true);
  expect(note).not.toHaveBeenCalled();

  // *Sync and promises emit zero notes
  expect(await mod.readFileSync('a.txt', 'utf8')).toBe('hello');
  expect(await mod.promises.readFile('a.txt', 'utf8')).toBe('hello');
  expect(note).not.toHaveBeenCalled();

  // Callback-less node:fs call still returns Promise and emits deduplicated guidance note
  expect(await mod.readFile('a.txt', 'utf8')).toBe('hello');
  expect(await mod.readFile('a.txt', 'utf8')).toBe('hello');
  expect(note).toHaveBeenCalledTimes(1);
  expect(note.mock.calls[0]?.[0]).toContain('node:fs/promises');
});

it('fails explicitly before hooks or mutation when unsupported semantic options are requested', async () => {
  const operation = vi.fn();
  const writeFile = vi.fn(async () => ({ ok: true, value: undefined }));
  const readBinaryFile = vi.fn(async () => ({ ok: true, value: new Uint8Array([1]) }));
  const mod = createFsModule(
    { writeFile, readBinaryFile } as unknown as FileSystem,
    '/repo',
    new AbortController().signal,
    Effect.runPromiseExit,
    { operation },
  ) as {
    promises: {
      rm: (p: string, options: unknown) => Promise<void>;
      writeFile: (p: unknown, d: unknown, o?: unknown) => Promise<void>;
      copyFile: (a: unknown, b: unknown, m?: unknown) => Promise<void>;
      access: (p: unknown, m?: unknown) => Promise<void>;
      readFile: (p: unknown, o?: unknown) => Promise<unknown>;
    };
  };

  await expect(mod.promises.rm('x', { recursive: 'yes' })).rejects.toMatchObject({ code: 'ERR_INVALID_ARG_TYPE' });
  await expect(mod.promises.rm('x', { recursive: true, maxRetries: 2 })).rejects.toMatchObject({ code: 'ENOTSUP' });
  await expect(mod.promises.writeFile('x.txt', 'hi', { flush: true })).rejects.toMatchObject({ code: 'ENOTSUP' });
  await expect(mod.promises.writeFile('x.txt', 'hi', { flag: 'wx' })).rejects.toMatchObject({ code: 'ENOTSUP' });
  await expect(mod.promises.writeFile('x.txt', 'hi', { mode: 0o600 })).rejects.toMatchObject({ code: 'ENOTSUP' });
  await expect(mod.promises.copyFile('a.txt', 'b.txt', FS_CONSTANTS.COPYFILE_EXCL)).rejects.toMatchObject({
    code: 'ENOTSUP',
  });
  await expect(mod.promises.copyFile('a.txt', 'b.txt', FS_CONSTANTS.COPYFILE_FICLONE_FORCE)).rejects.toMatchObject({
    code: 'ENOTSUP',
  });
  await expect(mod.promises.access('a.txt', FS_CONSTANTS.R_OK)).rejects.toMatchObject({ code: 'ENOTSUP' });
  await expect(mod.promises.readFile(new URL('https://example.com/a.txt'))).rejects.toMatchObject({
    code: 'ERR_INVALID_URL_SCHEME',
  });
  await expect(mod.promises.readFile('bad\0path')).rejects.toMatchObject({ code: 'ERR_INVALID_ARG_VALUE' });
  await expect(mod.promises.readFile('a.txt', 'bogus-encoding')).rejects.toMatchObject({
    code: 'ERR_INVALID_ARG_VALUE',
  });

  expect(operation).not.toHaveBeenCalled();
  expect(writeFile).not.toHaveBeenCalled();
});

it('rejects unlink on directories with EISDIR before calling remove', async () => {
  const remove = vi.fn(async () => ({ ok: true, value: undefined }));
  const fileInfo = vi.fn(async () => ({
    ok: true,
    value: { name: 'dir', kind: 'directory' as const, size: 0, mtimeMs: 0 },
  }));
  const mod = createFsModule(
    { remove, fileInfo } as unknown as FileSystem,
    '/repo',
    new AbortController().signal,
    Effect.runPromiseExit,
  ) as { promises: { unlink: (p: string) => Promise<void> } };

  await expect(mod.promises.unlink('dir')).rejects.toMatchObject({ code: 'EISDIR', syscall: 'unlink' });
  expect(remove).not.toHaveBeenCalled();
});

it('routes utimes through validated write hooks and rejects absent capability before dispatch', async () => {
  const utimes = vi.fn(async () => ({ ok: true, value: undefined }));
  const written = vi.fn();
  const signal = new AbortController().signal;
  const mod = createFsModule(
    { utimes } as unknown as FileSystem,
    '/repo',
    signal,
    Effect.runPromiseExit,
    {
      operation: async (call, perform) => {
        expect(call.name).toBe('fs.utimes');
        expect(call.args).toEqual(['/repo/input', 10, 20]);
        expect(() => call.validateArgs!(['other', 10, 21])).toThrow();
        return { value: await perform(['other', 10, 20]), notes: [] };
      },
    },
    written,
  ) as { promises: { utimes(path: string, atime: Date, mtime: number): Promise<void> } };
  await mod.promises.utimes('input', new Date(10000), 20);
  expect(utimes).toHaveBeenCalledWith('/repo/other', 10, 20, expect.anything());
  expect(written).toHaveBeenCalledWith('/repo/other');
  const operation = vi.fn();
  const limited = createFsModule({} as FileSystem, '/repo', signal, Effect.runPromiseExit, { operation }) as typeof mod;
  await expect(limited.promises.utimes('input', new Date(), 10)).rejects.toMatchObject({ code: 'ENOTSUP' });
  expect(operation).not.toHaveBeenCalled();
});
