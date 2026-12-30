import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHistoryOwnership, historyOwnershipLockPath } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const sqliteSource = () => Buffer.from('SQLite format 3\u0000');

describe('SQLite history ownership', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-history-owner-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('uses one lock through source and directory symlinks', async () => {
    const source = path.join(root, 'session.sqlite');
    fs.writeFileSync(source, sqliteSource());
    const alias = path.join(root, 'alias.sqlite');
    fs.symlinkSync(source, alias);
    const lease = await createHistoryOwnership().acquire(source);
    try {
      expect(historyOwnershipLockPath(alias)).toBe(historyOwnershipLockPath(source));
      await expect(createHistoryOwnership().acquire(alias)).rejects.toThrow('lock');
    } finally {
      await lease.release();
    }
  });

  it('rejects hard-linked SQLite files instead of permitting a second writer path', async () => {
    const source = path.join(root, 'session.sqlite');
    fs.writeFileSync(source, sqliteSource());
    fs.linkSync(source, path.join(root, 'alias.sqlite'));
    await expect(createHistoryOwnership().acquire(source)).rejects.toThrow('independent regular file');
  });

  it('holds the exclusive sidecar through the lease lifetime', async () => {
    const sourcePath = path.join(root, 'session.sqlite');
    fs.writeFileSync(sourcePath, sqliteSource());
    const first = createHistoryOwnership();
    const second = createHistoryOwnership();
    const lease = await first.acquire(sourcePath);

    expect(fs.existsSync(historyOwnershipLockPath(sourcePath))).toBe(true);
    await expect(second.acquire(sourcePath)).rejects.toThrow(/already|lock/i);

    await lease.release();
    const resumed = await second.acquire(sourcePath);
    await resumed.release();
  });

  it('rejects non-SQLite sources and ambiguous sidecars without reclaiming them', async () => {
    const sourcePath = path.join(root, 'legacy.sqlite');
    fs.writeFileSync(sourcePath, 'not sqlite');
    await expect(createHistoryOwnership().acquire(sourcePath)).rejects.toThrow(/not SQLite/);
    expect(fs.existsSync(historyOwnershipLockPath(sourcePath))).toBe(false);

    const staleLock = historyOwnershipLockPath(path.join(root, 'stale.sqlite'));
    fs.writeFileSync(staleLock, '{not-json');
    await expect(createHistoryOwnership().acquire(path.join(root, 'stale.sqlite'))).rejects.toThrow(/lock/i);
    expect(fs.readFileSync(staleLock, 'utf8')).toBe('{not-json');
  });

  it('recovers a complete dead-owner lock but never a live or ambiguous one', async () => {
    const sourcePath = path.join(root, 'session.sqlite');
    fs.writeFileSync(sourcePath, sqliteSource());
    const lockPath = historyOwnershipLockPath(sourcePath);
    const stale = {
      version: 1,
      format: 'po-v4-history-ownership',
      pid: 99999999,
      sourcePath: fs.realpathSync(sourcePath),
      token: '0cc2f679-c8a9-4b5f-8137-d50372c0b623',
    };
    fs.writeFileSync(lockPath, JSON.stringify(stale));
    const realKill = process.kill.bind(process);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === stale.pid) throw Object.assign(new Error('owner exited'), { code: 'ESRCH' });
      return realKill(pid, signal);
    });

    const lease = await createHistoryOwnership().acquire(sourcePath);
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid).toBe(process.pid);
    await expect(createHistoryOwnership().acquire(sourcePath)).rejects.toThrow(/already exists/);
    await lease.release();
    expect(fs.existsSync(lockPath)).toBe(false);

    fs.writeFileSync(lockPath, JSON.stringify({ ...stale, sourcePath: path.join(root, 'other.sqlite') }));
    await expect(createHistoryOwnership().acquire(sourcePath)).rejects.toThrow(/already exists/);
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).sourcePath).toBe(path.join(root, 'other.sqlite'));
    expect(fs.existsSync(`${lockPath}.recovery`)).toBe(false);
  });

  it('allows only one contender to recover and acquire a dead owner lock', async () => {
    const sourcePath = path.join(root, 'session.sqlite');
    fs.writeFileSync(sourcePath, sqliteSource());
    fs.writeFileSync(
      historyOwnershipLockPath(sourcePath),
      JSON.stringify({
        version: 1,
        format: 'po-v4-history-ownership',
        pid: 99999999,
        sourcePath: fs.realpathSync(sourcePath),
        token: '0cc2f679-c8a9-4b5f-8137-d50372c0b623',
      }),
    );
    const realKill = process.kill.bind(process);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === 99999999) throw Object.assign(new Error('owner exited'), { code: 'ESRCH' });
      return realKill(pid, signal);
    });
    const lockPath = historyOwnershipLockPath(sourcePath);
    const unlink = fs.promises.unlink.bind(fs.promises);
    let contender: Promise<unknown> | undefined;
    vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
      if (file === lockPath) {
        contender = Promise.resolve(createHistoryOwnership().acquire(sourcePath));
        // The original assertion below owns this rejection while the first writer finishes I/O.
        void contender.catch(() => undefined);
      }
      return unlink(file);
    });
    const lease = await createHistoryOwnership().acquire(sourcePath);
    expect(contender).toBeDefined();
    await expect(contender).rejects.toThrow(/already exists/);
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid).toBe(process.pid);
    await lease.release();
  });

  it('recovers a dead acquisition guard but refuses a live or unrecognizable guard', async () => {
    const sourcePath = path.join(root, 'session.sqlite');
    fs.writeFileSync(sourcePath, sqliteSource());
    const guard = `${historyOwnershipLockPath(sourcePath)}.recovery`;
    fs.mkdirSync(guard);
    const marker = path.join(guard, 'owner-0cc2f679-c8a9-4b5f-8137-d50372c0b623.json');
    fs.writeFileSync(marker, JSON.stringify({ pid: 99999999 }));
    const realKill = process.kill.bind(process);
    vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === 99999999) throw Object.assign(new Error('owner exited'), { code: 'ESRCH' });
      return realKill(pid, signal);
    });
    const lease = await createHistoryOwnership().acquire(sourcePath);
    expect(fs.existsSync(guard)).toBe(false);
    await lease.release();

    fs.mkdirSync(guard);
    fs.writeFileSync(marker, JSON.stringify({ pid: process.pid }));
    await expect(createHistoryOwnership().acquire(sourcePath)).rejects.toThrow(/already exists/);
    expect(fs.existsSync(marker)).toBe(true);
    fs.rmSync(marker);
    fs.writeFileSync(path.join(guard, 'unknown'), 'ambiguous');
    await expect(createHistoryOwnership().acquire(sourcePath)).rejects.toThrow(/already exists/);
    expect(fs.existsSync(path.join(guard, 'unknown'))).toBe(true);
  });

  it('delegates managed quiescence to the caller', async () => {
    const sourcePath = path.join(root, 'session.sqlite');
    fs.writeFileSync(sourcePath, sqliteSource());
    const assertQuiescent = vi.fn();
    const lease = await createHistoryOwnership({ assertQuiescent }).acquire(sourcePath);

    await lease.assertQuiescent();
    expect(assertQuiescent).toHaveBeenCalledWith(fs.realpathSync(sourcePath));
    await lease.release();
  });
});
