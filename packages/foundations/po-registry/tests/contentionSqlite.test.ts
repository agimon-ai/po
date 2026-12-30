import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { expect, it } from 'vitest';

import models from '../generated/models.sqlite';
import { createRegistryStore } from '../src/exports';
import { host, request } from './contentionHost';

it('arbitrates WAL writers across processes, survives a crashed writer and fences expired claims', async () => {
  const home = mkdtempSync(join(tmpdir(), 'registry-'));
  const file = join(home, 'leases.sqlite');
  const db = await createTestPoDb(file);
  db.admitModels('@agimon-ai/po-registry', models);
  const children: ChildProcess[] = [];
  const message = async (child: ChildProcess) => {
    const [value] = await once(child, 'message', { signal: AbortSignal.timeout(15000) });
    return value;
  };
  try {
    await db.connection.exec(readFileSync(new URL('../drizzle/sqlite/0001_baseline.sql', import.meta.url), 'utf8'));
    expect(await db.connection.get('PRAGMA journal_mode')).toEqual({ journal_mode: 'wal' });
    const env = { HOME: home, TMPDIR: home };
    const workers = Array.from({ length: 2 }, () =>
      fork(new URL('./contentionWorker.ts', import.meta.url), [file], { env, execArgv: [] }),
    );
    children.push(...workers);
    expect(await Promise.all(workers.map(message))).toEqual(['ready', 'ready']);
    const blocker = fork(new URL('./contentionCrash.ts', import.meta.url), [file], { env, execArgv: [] });
    children.push(blocker);
    expect(await message(blocker)).toBe('locked');
    const check = new DatabaseSync(file);
    try {
      expect(() => check.exec('BEGIN IMMEDIATE')).toThrow(/locked/);
    } finally {
      check.close();
    }
    await Promise.all(
      workers.map(async (child) => {
        child.send('start');
        expect(await message(child)).toBe('writing');
      }),
    );
    const attempts = workers.map(message);
    await delay(100);
    const exit = once(blocker, 'exit');
    blocker.kill('SIGKILL');
    await exit;
    const results = await Promise.all(attempts);
    for (const key of ['port', 'proc', 'lock']) expect(results.filter((row) => row[key])).toHaveLength(1);
    expect(await db.connection.get('select * from crash_marker')).toBeUndefined();
    const winner = results.find((row) => row.port);
    expect(winner.port.expiresAt).toBe(45100);
    let now = 45099;
    const dispatch = host(createRegistryStore(db, 'scope').leases, () => now);
    const claimToken = crypto.randomUUID();
    const claim = () => dispatch('port/claim', { ...request, port: 43210, claimToken });
    await expect(claim()).rejects.toThrow('PO_REGISTRY_CONFLICT');
    now++;
    const replacement = await claim();
    expect(replacement.leaseId).not.toBe(winner.port.leaseId);
    const release = (leaseId: string, generation: number, token: string) =>
      dispatch('port/release', { ...request, leaseId, generation, claimToken: token });
    await expect(release(winner.port.leaseId, winner.port.generation, winner.token)).rejects.toThrow(
      'PO_REGISTRY_STALE_LEASE',
    );
    await expect(release(replacement.leaseId, replacement.generation, winner.token)).rejects.toThrow(
      'PO_REGISTRY_STALE_LEASE',
    );
    expect(await release(replacement.leaseId, replacement.generation, claimToken)).toEqual({ released: true });
  } finally {
    await Promise.all(
      children.map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }),
    );
    await db.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
