import type { Log } from '../models/schema.js';
import { bucketStart, FOLD_VERSION, SCHEMA_VERSION } from './LogRollupService.js';
import type { SqliteDatabase } from './LogStorageService.js';
import { RollupBatch } from './rollupFold.js';

const chunkSize = 256;
const quietMs = 250;

type Work = {
  minutes: 1 | 15;
  start: number;
  before: number | null;
  mutations: unknown;
  batch: RollupBatch;
  last?: { timestamp: number; rowid: number };
};

export class RollupBackfill {
  private generation = 0;
  private running = false;
  private timer?: ReturnType<typeof setTimeout>;
  private quietUntil = 0;
  private previousWal = 0;
  private work?: Work;

  constructor(
    private readonly db: SqliteDatabase,
    private readonly decode: (row: Record<string, unknown>) => Log,
    private readonly walBytes: () => Promise<number>,
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(quietMs);
  }

  stop(): void {
    this.running = false;
    this.generation++;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.work = undefined;
  }

  noteWrite(): void {
    this.quietUntil = Date.now() + quietMs;
    if (this.running && !this.timer) this.schedule(quietMs);
  }

  private schedule(delay: number): void {
    const generation = this.generation;
    this.timer = setTimeout(() => void this.tick(generation), delay);
    this.timer.unref?.();
  }

  private async tick(generation: number): Promise<void> {
    let delay = quietMs;
    try {
      if (Date.now() < this.quietUntil) return;
      const wal = await this.walBytes();
      if (generation !== this.generation || Date.now() < this.quietUntil) return;
      const growth = wal - this.previousWal;
      this.previousWal = wal;
      // Checkpointed WAL files may remain allocated; defer on growth, not size alone.
      if (growth >= 4 * 1024 * 1024) return;
      this.work ??= this.next();
      if (!this.work) {
        this.timer = undefined;
        return;
      }
      this.slice(this.work);
      delay = 1;
    } catch {
      // Leave durable cursors unchanged on contention or failed replacement.
      if (generation === this.generation) this.work = undefined;
      delay = 1000;
    } finally {
      if (generation === this.generation && this.timer) this.schedule(delay);
    }
  }

  private mutations(minutes: number, start: number): unknown {
    return this.db
      .prepare('SELECT mutation_count FROM log_rollup_coverage WHERE granularity=? AND bucket_start=?')
      .get(minutes, start)?.mutation_count;
  }

  private next(): Work | undefined {
    for (const minutes of [1, 15] as const) {
      const column = 'backfill_' + minutes + 'm_before_ms';
      const state = this.db
        .prepare('SELECT * FROM log_rollup_state WHERE singleton=1 AND schema_version=? AND fold_version=?')
        .get(SCHEMA_VERSION, FOLD_VERSION);
      if (!state) return;
      const before = state[column] == null ? null : Number(state[column]);
      if (before !== null) {
        const row = this.db
          .prepare(
            'SELECT timestamp FROM logs INDEXED BY logs_timestamp_idx WHERE timestamp < ? ORDER BY timestamp DESC LIMIT 1',
          )
          .get(before);
        if (row) {
          const start = bucketStart(Number(row.timestamp), minutes);
          return { minutes, start, before, mutations: this.mutations(minutes, start), batch: new RollupBatch() };
        }
        this.db
          .prepare(
            'UPDATE log_rollup_state SET ' +
              column +
              '=NULL' +
              (minutes === 15 ? ',backfill_complete=1' : '') +
              ' WHERE singleton=1 AND ' +
              column +
              '=?',
          )
          .run(before);
      }
      const dirty = this.db
        .prepare(
          'SELECT bucket_start,mutation_count FROM log_rollup_coverage INDEXED BY log_rollup_dirty_idx WHERE granularity=? AND dirty=1 ORDER BY bucket_start DESC LIMIT 1',
        )
        .get(minutes);
      if (dirty)
        return {
          minutes,
          start: Number(dirty.bucket_start),
          before: null,
          mutations: dirty.mutation_count,
          batch: new RollupBatch(),
        };
    }
  }

  private slice(work: Work): void {
    const { minutes, start, last, before, batch, mutations } = work;
    const end = start + minutes * 60_000;
    // Seek within a timestamp tie separately so a large tie never rescans its prefix.
    const select = 'SELECT rowid,* FROM logs INDEXED BY logs_timestamp_idx WHERE ';
    const order = ' ORDER BY timestamp,rowid LIMIT ?';
    const rows = last
      ? this.db.prepare(select + 'timestamp=? AND rowid>?' + order).all(last.timestamp, last.rowid, chunkSize)
      : [];
    if (rows.length < chunkSize)
      rows.push(
        ...this.db
          .prepare(select + 'timestamp>=? AND timestamp<?' + order)
          .all(last ? last.timestamp + 1 : start, end, chunkSize - rows.length),
      );
    for (const row of rows) batch.add(this.decode(row), Number(row.rowid), minutes);
    if (rows.length === chunkSize) {
      const tail = rows[rows.length - 1]!;
      work.last = { timestamp: Number(tail.timestamp), rowid: Number(tail.rowid) };
      return;
    }
    this.work = undefined;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const column = 'backfill_' + minutes + 'm_before_ms';
      const state = this.db
        .prepare('SELECT * FROM log_rollup_state WHERE singleton=1 AND schema_version=? AND fold_version=?')
        .get(SCHEMA_VERSION, FOLD_VERSION);
      if (state && state[column] === before && this.mutations(minutes, start) === mutations) {
        batch.replace(this.db, minutes, start);
        if (before !== null)
          this.db.prepare('UPDATE log_rollup_state SET ' + column + '=? WHERE singleton=1').run(start);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
