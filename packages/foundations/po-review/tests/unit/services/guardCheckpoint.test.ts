import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createGuardCheckpointStore, type GuardTargetCheckpoint } from '../../../src/services/guardCheckpoint';

const owner = '@test/owner';
const otherOwner = '@test/other';
const sessionId = 's1';

function target(targetKey: string): GuardTargetCheckpoint {
  return { targetKey, state: 'held', policyRevision: 'r1', attempts: 1, updatedAt: 1 };
}

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('guard checkpoint owner-file transactions', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-guard-checkpoint-'));
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('retains distinct targets from concurrent upserts for one owner', async () => {
    const store = createGuardCheckpointStore({
      path,
      fs: createNodePlatform().env(dir),
      baseDirectory: dir,
      sessionId,
    });
    const first = target('first');
    const second = target('second');

    await Promise.all([store.upsertTarget(owner, first), store.upsertTarget(owner, second)]);

    expect(await store.getTarget(owner, first.targetKey)).toEqual(first);
    expect(await store.getTarget(owner, second.targetKey)).toEqual(second);
  });

  it('preserves unrelated targets when an upsert and delete overlap', async () => {
    const store = createGuardCheckpointStore({
      path,
      fs: createNodePlatform().env(dir),
      baseDirectory: dir,
      sessionId,
    });
    const removed = target('removed');
    const kept = target('kept');
    const added = target('added');
    await store.upsertTarget(owner, removed);
    await store.upsertTarget(owner, kept);

    await Promise.all([store.upsertTarget(owner, added), store.deleteTarget(owner, removed.targetKey)]);

    expect(await store.getTarget(owner, kept.targetKey)).toEqual(kept);
    expect(await store.getTarget(owner, added.targetKey)).toEqual(added);
    expect(await store.getTarget(owner, removed.targetKey)).toBeUndefined();
  });

  it('quarantines concurrent corrupt reads once and keeps the owner blocked after reopening', async () => {
    let timestamp = 0;
    const options = { path, fs: createNodePlatform().env(dir), baseDirectory: dir, sessionId, now: () => ++timestamp };
    const store = createGuardCheckpointStore(options);
    const entry = target('held');
    await store.upsertTarget(owner, entry);
    const sessionDir = path.join(dir, sessionId);
    const [checkpoint] = await fs.readdir(sessionDir);
    const corrupt = '{corrupt';
    await fs.writeFile(path.join(sessionDir, checkpoint!), corrupt, 'utf8');

    const results = await Promise.allSettled([
      store.getTarget(owner, entry.targetKey),
      store.getTarget(owner, entry.targetKey),
    ]);
    expect(results).toEqual([
      { status: 'rejected', reason: expect.any(Error) },
      { status: 'rejected', reason: expect.any(Error) },
    ]);
    const names = await fs.readdir(sessionDir);
    const archives = names.filter((name) => name.includes('.corrupt.'));
    expect(archives).toHaveLength(1);
    expect(names.filter((name) => name.endsWith('.quarantined.json'))).toHaveLength(1);
    expect(await fs.readFile(path.join(sessionDir, archives[0]!), 'utf8')).toBe(corrupt);
    expect(await fs.readFile(path.join(sessionDir, checkpoint!), 'utf8')).toBe(corrupt);

    const reopened = createGuardCheckpointStore(options);
    expect(await reopened.isQuarantined(owner)).toBe(true);
    await expect(reopened.getTarget(owner, entry.targetKey)).rejects.toThrow('quarantined');
    expect(await reopened.isQuarantined(otherOwner)).toBe(false);
  });

  it('continues queued operations after a failed atomic write', async () => {
    const files = createNodePlatform().env(dir);
    const store = createGuardCheckpointStore({ path, fs: files, baseDirectory: dir, sessionId });
    const failed = target('failed');
    const kept = target('kept');
    const renameStarted = barrier();
    const resumeRename = barrier();
    const rename = files.renameFile.bind(files);
    vi.spyOn(files, 'renameFile').mockImplementationOnce(async (source, destination, context) => {
      renameStarted.resolve();
      await resumeRename.promise;
      return rename(`${source}.missing`, destination, context);
    });

    const failedWrite = store.upsertTarget(owner, failed);
    await renameStarted.promise;
    const resultsPromise = Promise.allSettled([failedWrite, store.upsertTarget(owner, kept)]);
    try {
      await store.isQuarantined(otherOwner);
    } finally {
      resumeRename.resolve();
    }
    const results = await resultsPromise;

    expect(results).toEqual([
      { status: 'rejected', reason: expect.any(Error) },
      { status: 'fulfilled', value: undefined },
    ]);
    expect(await store.getTarget(owner, failed.targetKey)).toBeUndefined();
    expect(await store.getTarget(owner, kept.targetKey)).toEqual(kept);
    expect(await fs.readdir(path.join(dir, sessionId))).toEqual([expect.stringMatching(/^[a-f0-9]{24}\.json$/u)]);
  });

  it('shares the same owner queue across stores without blocking a different owner', async () => {
    const files = createNodePlatform().env(dir);
    const firstStore = createGuardCheckpointStore({ path, fs: files, baseDirectory: dir, sessionId });
    const otherStore = createGuardCheckpointStore({
      path,
      fs: createNodePlatform().env(dir),
      baseDirectory: dir,
      sessionId,
    });
    const first = target('first');
    const second = target('second');
    const independent = target('independent');
    const renameStarted = barrier();
    const resumeRename = barrier();
    const rename = files.renameFile.bind(files);
    vi.spyOn(files, 'renameFile').mockImplementationOnce(async (...args) => {
      renameStarted.resolve();
      await resumeRename.promise;
      return rename(...args);
    });

    const firstWrite = firstStore.upsertTarget(owner, first);
    await renameStarted.promise;
    const secondWrite = otherStore.upsertTarget(owner, second);
    try {
      await otherStore.upsertTarget(otherOwner, independent);
      expect(await firstStore.getTarget(otherOwner, independent.targetKey)).toEqual(independent);
    } finally {
      resumeRename.resolve();
      await Promise.all([firstWrite, secondWrite]);
    }

    expect(await otherStore.getTarget(owner, first.targetKey)).toEqual(first);
    expect(await firstStore.getTarget(owner, second.targetKey)).toEqual(second);
  });
});
