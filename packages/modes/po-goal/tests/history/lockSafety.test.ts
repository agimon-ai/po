import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { FileError, type FileSystem } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { acquireHistoryLock } from '../../src/services/historyLock/sync';
import { writeAtomic } from '../../src/services/historyStore/sync';

const err = (error: FileError) => ({ ok: false as const, error });
const platform = createNodePlatform();
const testPath = platform.path;
const testHostProcess = platform.hostProcess;

let directory: string;
let lockPath: string;
let testFs: FileSystem;
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(tmpdir(), 'po-lock-'));
  lockPath = path.join(directory, 'history.lock');
  testFs = platform.env(directory);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

describe('Goal lock safety', () => {
  it('never reclaims a live owner based on age', async () => {
    const owner = await acquireHistoryLock(testPath, testFs, testHostProcess, lockPath, { now: () => 0 });
    try {
      await expect(
        acquireHistoryLock(testPath, testFs, testHostProcess, lockPath, { timeoutMs: 100, retryMs: 1 }),
      ).rejects.toThrow('Timed out');
      expect(JSON.parse(await fs.readFile(path.join(lockPath, 'owner.json'), 'utf8')).token).toBe(owner.token);
    } finally {
      await owner.release();
    }
  });

  it('cleans up after the owner file cannot be written', async () => {
    vi.spyOn(testFs, 'writeFileWithOptions').mockRejectedValueOnce(new Error('disk full'));
    await expect(acquireHistoryLock(testPath, testFs, testHostProcess, lockPath)).rejects.toThrow('disk full');
    expect(await fs.readdir(directory)).toEqual([]);
  });

  it('does not let competing reclaimers or a stale release remove the new lock', async () => {
    const old = await acquireHistoryLock(testPath, testFs, testHostProcess, lockPath);
    await fs.writeFile(
      path.join(lockPath, 'owner.json'),
      JSON.stringify({ token: old.token, pid: 999999, createdAt: 0 }),
    );
    const pending = Array.from({ length: 8 }, () =>
      acquireHistoryLock(testPath, testFs, testHostProcess, lockPath, {
        pidAlive: (pid) => pid !== 999999,
        timeoutMs: 250,
        retryMs: 2,
      }),
    );
    const results = await Promise.allSettled(pending);
    const winners = results.filter((result) => result.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    const winner = winners[0]!.value;
    await old.release();
    expect(JSON.parse(await fs.readFile(path.join(lockPath, 'owner.json'), 'utf8')).token).toBe(winner.token);
    await winner.release();
  });

  it('cannot retire a replacement from a suspended owner read', async () => {
    const old = await acquireHistoryLock(testPath, testFs, testHostProcess, lockPath);
    const read = testFs.readTextFile.bind(testFs);
    let resume!: () => void;
    let ready!: () => void;
    const paused = new Promise<void>((done) => {
      ready = done;
    });
    const gate = new Promise<void>((done) => {
      resume = done;
    });
    vi.spyOn(testFs, 'readTextFile').mockImplementationOnce(async (file, context) => {
      const result = await read(file, context);
      ready();
      await gate;
      return result;
    });
    const firstRelease = old.release();
    await paused;
    const replacement = old.release().then(() => acquireHistoryLock(testPath, testFs, testHostProcess, lockPath));
    try {
      await replacement;
    } finally {
      resume();
    }
    await firstRelease;
    const current = await replacement;
    expect(JSON.parse(await fs.readFile(path.join(lockPath, 'owner.json'), 'utf8')).token).toBe(current.token);
    await current.release();
  });

  it('fails closed after a crash during retirement and explains offline recovery', async () => {
    const old = await acquireHistoryLock(testPath, testFs, testHostProcess, lockPath);
    const marker = path.join(lockPath, '.retiring');
    await fs.mkdir(marker);
    const options = { timeoutMs: 100, retryMs: 2, pidAlive: () => false };
    await expect(acquireHistoryLock(testPath, testFs, testHostProcess, lockPath, options)).rejects.toThrow(
      /Timed out.*retiring.*stop all writers/,
    );
    expect(JSON.parse(await fs.readFile(path.join(lockPath, 'owner.json'), 'utf8')).token).toBe(old.token);
    expect(await fs.readdir(directory)).toEqual(['history.lock']);
    await fs.rmdir(marker);
    const fresh = await acquireHistoryLock(testPath, testFs, testHostProcess, lockPath, options);
    await fresh.release();
  });

  it('does not treat owner read I/O errors as malformed records', async () => {
    const old = await acquireHistoryLock(testPath, testFs, testHostProcess, lockPath);
    vi.spyOn(testFs, 'readTextFile').mockResolvedValueOnce(
      err(new FileError({ code: 'unknown', message: 'io fault', path: lockPath, nativeCode: 'EIO' })),
    );
    await expect(acquireHistoryLock(testPath, testFs, testHostProcess, lockPath, { staleMs: 0 })).rejects.toThrow(
      'io fault',
    );
    expect(JSON.parse(await fs.readFile(path.join(lockPath, 'owner.json'), 'utf8')).token).toBe(old.token);
    await old.release();
  });

  it('accepts unsupported directory sync without hiding file failures', async () => {
    const file = path.join(directory, 'history.json');
    vi.spyOn(testFs, 'flushDir').mockResolvedValueOnce(
      err(
        new FileError({
          code: 'not_supported',
          message: 'unsupported',
          path: directory,
          nativeCode: 'ENOTSUP',
        }),
      ),
    );
    await Effect.runPromise(writeAtomic(testPath, testFs, testHostProcess, file, 'original'));
    vi.spyOn(testFs, 'writeFileWithOptions').mockResolvedValueOnce(
      err(
        new FileError({
          code: 'unknown',
          message: 'file fault',
          path: file,
          nativeCode: 'ENOTSUP',
        }),
      ),
    );
    await expect(
      Effect.runPromise(writeAtomic(testPath, testFs, testHostProcess, file, 'replacement')),
    ).rejects.toThrow('file fault');
    expect(await fs.readFile(file, 'utf8')).toBe('original');
    expect(await fs.readdir(directory)).toEqual(['history.json']);
  });

  it('surfaces genuine directory fsync errors after publication', async () => {
    const file = path.join(directory, 'history.json');
    vi.spyOn(testFs, 'flushDir').mockResolvedValueOnce(
      err(
        new FileError({
          code: 'unknown',
          message: 'directory I/O failed',
          path: directory,
          nativeCode: 'EIO',
        }),
      ),
    );
    await expect(Effect.runPromise(writeAtomic(testPath, testFs, testHostProcess, file, 'published'))).rejects.toThrow(
      'directory I/O failed',
    );
    expect(await fs.readFile(file, 'utf8')).toBe('published');
  });
});
