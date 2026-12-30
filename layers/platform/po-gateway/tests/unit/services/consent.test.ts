import path from 'node:path';

import { type FileSystem } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createGatewayConsent } from '../../../src/services/consent';

function fixture(saved = '[]') {
  const files = new Map<string, string>([['/consent.json', saved]]);
  const renameFile = vi.fn(async (from: string, to: string) => {
    files.set(to, files.get(from)!);
    files.delete(from);
    return { ok: true as const, value: undefined };
  });
  const fs = {
    readTextFile: async () => ({ ok: true, value: files.get('/consent.json') }),
    createDir: async () => ({ ok: true, value: undefined }),
    writeFile: async (file: string, text: string) => {
      files.set(file, text);
      return { ok: true, value: undefined };
    },
    renameFile,
    remove: async () => ({ ok: true, value: undefined }),
  } as unknown as FileSystem;
  const onDisable = vi.fn();
  return {
    files,
    renameFile,
    onDisable,
    create: () =>
      Effect.runPromise(
        createGatewayConsent({
          invocation: { runExit: Effect.runPromiseExit },
          fs,
          path,
          file: '/consent.json',
          onDisable,
        }),
      ),
  };
}

describe('gateway consent', () => {
  it('persists before activation and reloads saved consent', async () => {
    const f = fixture();
    const consent = await f.create();
    let commit!: () => void;
    const rename = f.renameFile.getMockImplementation()!;
    f.renameFile.mockImplementationOnce(
      (from, to) =>
        new Promise((resolve) => {
          commit = () => {
            void rename(from, to).then(resolve);
          };
        }),
    );
    const enabling = consent.set('p', true);
    await vi.waitFor(() => expect(f.renameFile).toHaveBeenCalledOnce());
    expect(consent.shared('p')).toBe(false);
    commit();
    await enabling;
    expect(consent.shared('p')).toBe(true);
    expect((await f.create()).shared('p')).toBe(true);
  });
  it('disables and aborts immediately even when persistence fails, then permits explicit recovery', async () => {
    const f = fixture('["p"]');
    const consent = await f.create();
    f.renameFile.mockRejectedValueOnce(new Error('disk unavailable'));
    const disabling = consent.set('p', false);
    expect(consent.shared('p')).toBe(false);
    expect(f.onDisable).toHaveBeenCalledWith('p');
    await expect(disabling).rejects.toThrow('disk unavailable');
    expect(consent.shared('p')).toBe(false);
    await consent.set('q', true);
    expect(consent.shared('p')).toBe(false);
    await consent.set('p', true);
    expect(consent.shared('p')).toBe(true);
  });
  it('serializes enables and disables without stale activation or lost providers', async () => {
    const f = fixture();
    const consent = await f.create();
    await Promise.all([consent.set('p', true), consent.set('q', true), consent.set('p', false)]);
    await consent.drain();
    expect(consent.shared('p')).toBe(false);
    expect(consent.shared('q')).toBe(true);
    expect(JSON.parse(f.files.get('/consent.json')!)).toEqual(['q']);
  });
  it.each(['{}', '[""]', '[1]', 'invalid'])('fails closed for invalid persisted consent %s', async (saved) => {
    await expect(fixture(saved).create()).rejects.toThrow();
  });
});

it('revokes during a pending enable and drains all admitted writes in order', async () => {
  const f = fixture('["p"]');
  const consent = await f.create();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const rename = f.renameFile.getMockImplementation()!;
  f.renameFile.mockImplementationOnce(async (from, to) => {
    await held;
    return rename(from, to);
  });
  const enable = consent.set('p', true);
  await vi.waitFor(() => expect(f.renameFile).toHaveBeenCalledOnce());
  const revoke = consent.set('p', false);
  expect(consent.shared('p')).toBe(false);
  expect(f.onDisable).toHaveBeenCalledOnce();
  const drained = vi.fn();
  const drain = consent.drain().then(drained);
  await Promise.resolve();
  expect(drained).not.toHaveBeenCalled();
  release();
  await enable;
  expect(consent.shared('p')).toBe(false);
  await drain;
  expect(f.files.get('/consent.json')).toBe('[]');
  await revoke;
});
