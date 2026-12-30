import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { createNodeLogStorageHost } from '../../src/bin/nodeHost';
import type { Log } from '../../src/models/schema';
import { initializeRollups } from '../../src/services/LogRollupService';
import type { SqliteDatabase } from '../../src/services/LogStorageService';
import { RollupBackfill } from '../../src/services/rollupBackfill';

let db: SqliteDatabase;
let scheduler: RollupBackfill;
const decode = (row: Record<string, unknown>) =>
  ({ timestamp: new Date(Number(row.timestamp)), service: 'test', level: 'info', message: 'hello' }) as Log;
const state = () => db.prepare('SELECT * FROM log_rollup_state').get();
const buckets = () =>
  db.prepare('SELECT bucket_start,row_count FROM log_time_rowid_buckets ORDER BY bucket_start').all();
const turn = () => vi.advanceTimersToNextTimerAsync();

beforeEach(() => {
  vi.useFakeTimers();
  db = createNodeLogStorageHost().openDatabase(':memory:');
  db.exec('CREATE TABLE logs(timestamp INTEGER); CREATE INDEX logs_timestamp_idx ON logs(timestamp)');
  scheduler = new RollupBackfill(db, decode, async () => 0);
});

afterEach(() => {
  scheduler.stop();
  db.close();
  vi.useRealTimers();
});

it('persists newest-first progress and resumes one-minute before fifteen-minute buckets', async () => {
  db.exec('INSERT INTO logs VALUES (1),(900001)');
  initializeRollups(db);
  scheduler.start();
  scheduler.start();
  expect(vi.getTimerCount()).toBe(1);
  expect(buckets()).toEqual([]);
  await turn();
  expect(buckets()).toEqual([{ bucket_start: 900000, row_count: 1 }]);
  scheduler.stop();
  expect(vi.getTimerCount()).toBe(0);
  expect(state()).toMatchObject({ backfill_1m_before_ms: 900000, backfill_15m_before_ms: 1800000 });
  scheduler = new RollupBackfill(db, decode, async () => 0);
  scheduler.start();
  await turn();
  expect(buckets()).toHaveLength(2);
  await turn();
  expect(state()).toMatchObject({ backfill_1m_before_ms: null, backfill_15m_before_ms: 900000 });
  await vi.advanceTimersByTimeAsync(100);
  expect(state()?.backfill_complete).toBe(1);
  expect(db.prepare('SELECT SUM(records) AS n FROM log_stats_15m').get()?.n).toBe(2);
  expect(vi.getTimerCount()).toBe(0);
});

it('retries a mutated dense timestamp tie and repairs emptied dirty buckets after completion', async () => {
  db.exec(
    'WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<300) INSERT INTO logs SELECT 1 FROM seq',
  );
  initializeRollups(db);
  scheduler.start();
  await turn();
  expect(buckets()).toEqual([]);
  db.exec('DELETE FROM logs WHERE rowid=1');
  await turn();
  expect(buckets()).toEqual([]);
  expect(state()?.backfill_1m_before_ms).toBe(60000);
  await vi.advanceTimersByTimeAsync(100);
  expect(buckets()).toEqual([{ bucket_start: 0, row_count: 299 }]);
  expect(state()?.backfill_complete).toBe(1);
  db.exec('DELETE FROM logs');
  scheduler.noteWrite();
  await vi.advanceTimersByTimeAsync(500);
  expect(buckets()).toEqual([]);
  expect(db.prepare('SELECT * FROM log_rollup_coverage').all()).toEqual([]);
  expect(db.prepare('SELECT * FROM log_stats_15m').all()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it('defers under ingestion and WAL growth, and rolls replacement and cursor back together', async () => {
  db.exec('INSERT INTO logs VALUES (1)');
  initializeRollups(db);
  db.exec("CREATE TRIGGER fail_cursor BEFORE UPDATE ON log_rollup_state BEGIN SELECT RAISE(ABORT,'failed'); END");
  const wal = vi.fn(async () => 8 * 1024 * 1024);
  scheduler = new RollupBackfill(db, decode, wal);
  scheduler.start();
  await vi.advanceTimersByTimeAsync(200);
  scheduler.noteWrite();
  await turn();
  expect(wal).not.toHaveBeenCalled();
  await turn();
  expect(buckets()).toEqual([]);
  await turn();
  expect(buckets()).toEqual([]);
  expect(state()?.backfill_1m_before_ms).toBe(60000);
  db.exec('DROP TRIGGER fail_cursor');
  await turn();
  expect(buckets()).toHaveLength(1);
});

it('does not revive an in-flight turn after stop', async () => {
  initializeRollups(db);
  let finish!: (bytes: number) => void;
  scheduler = new RollupBackfill(
    db,
    decode,
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  scheduler.start();
  await turn();
  scheduler.stop();
  finish(0);
  await Promise.resolve();
  expect(vi.getTimerCount()).toBe(0);
});

it('replaces rather than increments a dirty bucket behind completed cursors', async () => {
  db.exec('INSERT INTO logs VALUES(1)');
  initializeRollups(db);
  scheduler.start();
  await vi.advanceTimersByTimeAsync(500);
  expect(state()?.backfill_complete).toBe(1);
  db.exec('INSERT INTO logs VALUES(2)');
  scheduler.noteWrite();
  await vi.advanceTimersByTimeAsync(500);
  expect(buckets()).toEqual([{ bucket_start: 0, row_count: 2 }]);
  expect(db.prepare('SELECT SUM(records) AS n FROM log_stats_15m').get()?.n).toBe(2);
  expect(db.prepare('SELECT * FROM log_rollup_coverage WHERE dirty=1').all()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});
