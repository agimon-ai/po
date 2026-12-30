import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Check } from 'typebox/value';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { WorktreeRecordSchema } from '../../../../src/schemas/apiContracts';
import { createWorktreeRegistry } from '../../../../src/services/worktreeRegistry';
import { WORKTREE_RECORD_VERSION, type WorktreeRecord } from '../../../../src/types/worktreeRegistry';
import { createTestGitHost } from '../../../support/gitSandbox';

const testHost = createTestGitHost();
let directory: string;
let file: string;

function record(overrides: Partial<WorktreeRecord> = {}): WorktreeRecord {
  return {
    version: WORKTREE_RECORD_VERSION,
    id: 'w1',
    branch: 'wt/fix-auth',
    baseRef: 'main',
    path: '/wt/repo--abc/wt-fix-auth--1234',
    repositoryRoot: '/repo',
    sessionId: 's1',
    parentSessionId: 'p1',
    status: 'running',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-git-registry-'));
  file = path.join(directory, 'worktrees.json');
});

afterEach(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('createWorktreeRegistry', () => {
  it('reads an empty registry when the file does not exist', async () => {
    expect(await createWorktreeRegistry(file, { host: testHost }).list()).toEqual([]);
  });

  it('round-trips records through replace and list', async () => {
    const registry = createWorktreeRegistry(file, { host: testHost });
    const entries = [record(), record({ id: 'w2', sessionId: 's2' })];
    await registry.replace(entries);
    expect(await registry.list()).toEqual(entries);
  });

  it('replaces the whole file rather than merging', async () => {
    const registry = createWorktreeRegistry(file, { host: testHost });
    await registry.replace([record()]);
    await registry.replace([record({ id: 'w2' })]);
    expect((await registry.list()).map((entry) => entry.id)).toEqual(['w2']);
  });

  it('normalizes v1 without inventing sparse fields and writes only v2', async () => {
    const legacy = { ...record(), version: 1 };
    fs.writeFileSync(file, JSON.stringify({ version: 1, entries: [legacy] }));
    const registry = createWorktreeRegistry(file, { host: testHost });
    expect(await registry.list()).toEqual([record()]);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).version).toBe(1);
    await registry.replace(await registry.list());
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ version: 2, entries: [record()] });
  });

  it('round-trips sparse v2 records matching the API schema', async () => {
    const entry = record({ sparseProfile: 'dev', extraFolders: ['docs'], sparseFingerprint: 'abc', backend: 'rift' });
    const registry = createWorktreeRegistry(file, { host: testHost });
    await registry.replace([entry]);
    expect(await registry.list()).toEqual([entry]);
    expect(Check(WorktreeRecordSchema, entry)).toBe(true);
    expect(Check(WorktreeRecordSchema, { ...entry, version: 1 })).toBe(false);
    expect(Check(WorktreeRecordSchema, { ...entry, backend: 'unknown' })).toBe(false);
  });

  it('keeps malformed, unsupported, and unreadable registries distinct from missing', async () => {
    for (const contents of [
      '{',
      'null',
      '[]',
      '"text"',
      JSON.stringify({ version: 99, entries: [] }),
      JSON.stringify({ version: 2, entries: {} }),
      ...[
        null,
        { ...record(), version: 99 },
        { ...record(), id: '' },
        { ...record(), repositoryRoot: undefined },
        { ...record(), baseRef: 7 },
        { ...record(), status: 'unknown' },
        { ...record(), sparseProfile: '../bad' },
        { ...record(), extraFolders: ['/docs'] },
        { ...record(), sparseFingerprint: 5 },
      ].map((entry) => JSON.stringify({ version: 2, entries: [record(), entry] })),
    ]) {
      fs.writeFileSync(file, contents);
      await expect(createWorktreeRegistry(file, { host: testHost }).list()).rejects.toMatchObject({
        code: 'registry_read_failed',
      });
      expect(fs.readFileSync(file, 'utf8')).toBe(contents);
    }
    fs.rmSync(file);
    fs.mkdirSync(file);
    await expect(createWorktreeRegistry(file, { host: testHost }).list()).rejects.toMatchObject({
      code: 'registry_read_failed',
    });
  });

  it('refuses malformed import completion instead of silently reimporting', async () => {
    for (const sparoImport of [
      null,
      {},
      { source: '/source', sourceDigest: 'bad', completedAt: 'bad', recordIds: [] },
    ]) {
      const contents = JSON.stringify({ version: 2, entries: [], sparoImport });
      fs.writeFileSync(file, contents);
      const registry = createWorktreeRegistry(file, { host: testHost });
      await expect(registry.list()).rejects.toMatchObject({ code: 'registry_read_failed' });
      await expect(registry.replace([])).rejects.toMatchObject({ code: 'registry_read_failed' });
      expect(fs.readFileSync(file, 'utf8')).toBe(contents);
    }
  });

  it('refuses malformed replacement records without overwriting good state', async () => {
    const registry = createWorktreeRegistry(file, { host: testHost });
    await registry.replace([record()]);
    await expect(registry.replace([record({ sparseProfile: '' })])).rejects.toMatchObject({
      code: 'registry_read_failed',
    });
    expect(await registry.list()).toEqual([record()]);
  });
});

describe('registry process coordination', () => {
  it('waits for a foreign process lock before re-reading and committing', async () => {
    const child = spawn(
      process.execPath,
      [
        '-e',
        `
      const fs = require('node:fs');
      const lock = process.argv[1] + '.lock';
      fs.mkdirSync(lock);
      process.send('locked');
      process.stdin.once('data', () => { fs.rmdirSync(lock); process.exit(0); });
    `,
        file,
      ],
      { stdio: ['pipe', 'pipe', 'pipe', 'ipc'] },
    );
    try {
      await once(child, 'message', { signal: AbortSignal.timeout(2000) });
      const registry = createWorktreeRegistry(file, { host: testHost });
      let entered = false;
      const operation = registry.transaction(async () => {
        entered = true;
        await registry.replace([record()]);
      });
      expect(entered).toBe(false);
      const exited = once(child, 'exit', { signal: AbortSignal.timeout(2000) });
      child.stdin!.write('release');
      await exited;
      await operation;
      expect(await registry.list()).toEqual([record()]);
      expect(fs.existsSync(`${file}.lock`)).toBe(false);
    } finally {
      child.kill();
    }
  });

  it('cancels a waiting writer without stealing an existing lock', async () => {
    fs.mkdirSync(`${file}.lock`);
    const controller = new AbortController();
    const operation = createWorktreeRegistry(file, { host: testHost }).transaction(() => {
      throw new Error('must not enter');
    }, controller.signal);
    controller.abort();
    await expect(operation).rejects.toMatchObject({ name: 'AbortError' });
    expect(fs.existsSync(`${file}.lock`)).toBe(true);
  });
});

it('holds the lock until an admitted writer drains even when cancelled', async () => {
  let notify!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    notify = resolve;
  });
  const finish = new Promise<void>((resolve) => {
    release = resolve;
  });
  const controller = new AbortController();
  const store = createWorktreeRegistry(file, { host: testHost });
  const pending = store.transaction(async () => {
    notify();
    await finish;
    await store.replace([record()]);
    return 'committed';
  }, controller.signal);
  await entered;
  controller.abort();
  await new Promise((resolve) => setImmediate(resolve));
  expect(fs.existsSync(file + '.lock')).toBe(true);
  release();
  expect(await pending).toBe('committed');
  expect(fs.existsSync(file + '.lock')).toBe(false);
  expect(await store.list()).toEqual([record()]);
});
