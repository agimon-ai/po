import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { BrokerLockLostError } from '../src/dataTypes/BrokerLockLostError';
import {
  acquireBrokerLock,
  readBrokerLock,
  releaseBrokerLock,
  withBrokerLockGuard,
} from '../src/services/nodePlatform/brokerLock';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-broker-lock-'));
  dirs.push(dir);
  return dir;
}

describe('broker.lock monotonic generation fencing', () => {
  it('acquires monotonically, refuses live contention, and releases owner-safely', async () => {
    const dir = await tempDir();
    const alive = new Set<number>([1001, 1002]);
    const isProcessAlive = (pid: number) => alive.has(pid);

    const first = await acquireBrokerLock(dir, { parentPid: 1001, isProcessAlive });
    expect(first).toEqual({ ownerId: expect.any(String), generation: 1 });

    // Second live broker hits the live lock and stays read-only non-owner.
    const secondContended = await acquireBrokerLock(dir, { parentPid: 1002, isProcessAlive });
    expect(secondContended).toBeUndefined();

    // Wrong owner cannot release the live lock.
    expect(await releaseBrokerLock(dir, { ownerId: 'wrong-owner', generation: 1 }, { isProcessAlive })).toBe(false);

    // Owner releases cleanly -> released: true preserves monotonic generation.
    expect(await releaseBrokerLock(dir, first!, { isProcessAlive })).toBe(true);
    expect(await readBrokerLock(dir)).toMatchObject({ ownerId: first!.ownerId, generation: 1, released: true });

    // Next acquirer increments generation monotonically to 2.
    const second = await acquireBrokerLock(dir, { parentPid: 1002, isProcessAlive });
    expect(second).toEqual({ ownerId: expect.any(String), generation: 2 });
    expect(second!.ownerId).not.toBe(first!.ownerId);
  });

  it('fences a superseded child commit after stale-parent takeover advances generation', async () => {
    const dir = await tempDir();
    const alive = new Set<number>([2001, 2002]);
    const isProcessAlive = (pid: number) => alive.has(pid);

    const oldOwner = await acquireBrokerLock(dir, { parentPid: 2001, isProcessAlive });
    expect(oldOwner).toBeDefined();

    // Child commit succeeds while parent 2001 holds generation 1.
    const ok = await withBrokerLockGuard(dir, oldOwner!, async () => 'committed', { isProcessAlive });
    expect(ok).toBe('committed');

    // Kill old parent 2001 and let successor 2002 take over generation 2.
    alive.delete(2001);
    const successor = await acquireBrokerLock(dir, { parentPid: 2002, isProcessAlive });
    expect(successor).toEqual({ ownerId: expect.any(String), generation: 2 });

    // Old child resumes at commit and is fenced out before mutating pins/activation.
    let mutated = false;
    await expect(
      withBrokerLockGuard(
        dir,
        oldOwner!,
        async () => {
          mutated = true;
        },
        { isProcessAlive },
      ),
    ).rejects.toBeInstanceOf(BrokerLockLostError);
    expect(mutated).toBe(false);

    // Old owner release cannot clobber successor's generation 2 lock.
    expect(await releaseBrokerLock(dir, oldOwner!, { isProcessAlive })).toBe(false);
    expect(await readBrokerLock(dir)).toMatchObject({ ownerId: successor!.ownerId, generation: 2, released: false });
  });
});
