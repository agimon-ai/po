import type { Log, NewLog } from '../models/schema.js';
import { createLogSinkLogger } from '../utils/logger.js';
import { DEFAULT_DATABASE_MAX_BYTES } from './DatabaseRetentionConfig.js';
import { LogStorageService, type LogStorageHost } from './LogStorageService.js';

/** Exclusive directory capability. Reject links, return basenames only and tolerate absent sidecars. */
export interface LogShardHost extends LogStorageHost {
  listShardFiles(): Promise<string[]>;
  shardPath(name: string): string;
  removeShardFile(name: string): Promise<void>;
}

export interface LogShardOptions {
  shardBytes?: number;
  totalBytes?: number;
  metricsPath?: string;
}

const owned = /^po-raw-(\d{16})\.sqlite$/;
const suffixes = ['', '-wal', '-shm'];

/** Single owner. The active shard may exceed the budget by one indivisible batch. */
export class LogShardStore {
  private tail = Promise.resolve();
  private names?: string[];
  private writer?: LogStorageService;
  private readonly shardBytes: number;
  private readonly totalBytes: number;

  constructor(
    private readonly host: LogShardHost,
    private readonly options: LogShardOptions = {},
  ) {
    this.shardBytes = options.shardBytes ?? 1_000_000_000;
    this.totalBytes = options.totalBytes ?? DEFAULT_DATABASE_MAX_BYTES;
    if (![this.shardBytes, this.totalBytes].every((n) => Number.isSafeInteger(n) && n > 0)) {
      throw new RangeError('Shard and total byte limits must be positive safe integers');
    }
  }

  hasSharedMetrics(): boolean {
    return !!this.options.metricsPath;
  }

  private serialize<T>(run: () => Promise<T>): Promise<T> {
    const result = this.tail.then(run);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async size(name: string): Promise<number> {
    let bytes = 0;
    for (const suffix of suffixes) {
      try {
        const stat = await this.host.stat(this.host.shardPath(name + suffix));
        if (!stat.isFile()) throw new Error('Expected a regular shard file');
        bytes += stat.size;
      } catch (error) {
        if (!suffix || (error as { code?: string })?.code !== 'ENOENT') throw error;
      }
    }
    return bytes;
  }

  private async evict(names: string[]): Promise<void> {
    if (names.length < 2) return;
    const sizes = await Promise.all(names.map((name) => this.size(name)));
    let total = sizes.reduce((a, b) => a + b, 0);
    while (total > this.totalBytes && names.length > 1) {
      const oldest = names[0];
      // Remove the discovery key first: interrupted cleanup must not resurrect stale data.
      await this.host.removeShardFile(oldest);
      names.shift();
      total -= sizes.shift()!;
      for (const suffix of suffixes.slice(1)) await this.host.removeShardFile(oldest + suffix);
    }
  }

  private async recover(): Promise<string[]> {
    if (this.names) return this.names;
    const files = new Set(await this.host.listShardFiles());
    const names = [...files].filter((name) => owned.test(name)).sort();
    // Finish interrupted evictions before a sequence number can be reused.
    for (const file of files) {
      const base = file.slice(0, -4);
      if ((file.endsWith('-wal') || file.endsWith('-shm')) && owned.test(base) && !files.has(base)) {
        await this.host.removeShardFile(file);
      }
    }
    await this.evict(names);
    this.names = names;
    return names;
  }

  insertBatch(entries: NewLog[]): Promise<Log[]> {
    return this.serialize(async () => {
      if (!entries.length) return [];
      const names = await this.recover();
      const last = names.at(-1);
      const rotate = !last || (await this.size(last)) >= Math.min(this.shardBytes, this.totalBytes);
      if (rotate) {
        await this.writer?.disconnect();
        this.writer = undefined;
      }
      if (!this.writer) {
        const sequence = last ? BigInt(owned.exec(last)![1]) + 1n : 1n;
        const name = rotate ? 'po-raw-' + String(sequence).padStart(16, '0') + '.sqlite' : last;
        if (!owned.test(name)) throw new Error('Shard sequence exhausted');
        const metricsPath = this.options.metricsPath;
        const rollups = metricsPath ? { ...this.host.rollups, metricsPath } : this.host.rollups;
        const writer = new LogStorageService({ ...this.host, rollups });
        try {
          await writer.initializeDatabase(this.host.shardPath(name));
        } catch (error) {
          await writer.disconnect();
          throw error;
        }
        this.writer = writer;
        if (rotate) names.push(name);
      }
      const logs = await this.writer.insertBatch(entries);
      try {
        await this.evict(names);
      } catch (error) {
        // Do not invite retries of a committed batch.
        (this.host.logger ?? createLogSinkLogger()).warn('Shard eviction failed', { error });
      }
      return logs;
    });
  }

  /** Global reports use the metrics file. Ordinary log searches never attach it. */
  withMetrics<T>(fn: (storage: LogStorageService) => Promise<T>): Promise<T> {
    return this.serialize(async () => {
      const metricsPath = this.options.metricsPath;
      if (!metricsPath) throw new Error('No metrics database configured');
      const name = (await this.recover()).at(-1);
      if (!name) return this.withEmptyHead(fn);
      const reader = new LogStorageService({
        ...this.host,
        withHistory: (fn) => this.readPinned(false, fn),
        rollups: { read: true, metricsPath },
      });
      try {
        await reader.openReadOnlyDatabase(this.host.shardPath(name));
        return await fn(reader);
      } finally {
        await reader.disconnect();
      }
    });
  }

  async withEmptyHead<T>(fn: (storage: LogStorageService) => Promise<T>): Promise<T> {
    const storage = new LogStorageService({ ...this.host, rollups: undefined });
    try {
      await storage.initializeDatabase('', true);
      return await fn(storage);
    } finally {
      await storage.disconnect();
    }
  }
  withHead<T>(fn: (head: LogStorageService | undefined) => Promise<T>): Promise<T> {
    return this.read(true, (readers) => fn(readers[0]));
  }

  /** Explicit history only. Readers are valid only inside the callback. Do not reenter this store from it. */
  withReaders<T>(fn: (newestFirst: readonly LogStorageService[]) => Promise<T>): Promise<T> {
    return this.read(false, fn);
  }

  private read<T>(headOnly: boolean, fn: (readers: readonly LogStorageService[]) => Promise<T>): Promise<T> {
    return this.serialize(() => this.readPinned(headOnly, fn));
  }
  private async readPinned<T>(
    headOnly: boolean,
    fn: (readers: readonly LogStorageService[]) => Promise<T>,
  ): Promise<T> {
    const readers: LogStorageService[] = [];
    try {
      for (const name of [...(await this.recover())].reverse()) {
        const reader = new LogStorageService(this.host);
        await reader.openReadOnlyDatabase(this.host.shardPath(name));
        readers.push(reader);
        if (headOnly) break;
      }
      return await fn(readers);
    } finally {
      await Promise.all(readers.map((reader) => reader.disconnect()));
    }
  }

  disconnect(): Promise<void> {
    return this.serialize(async () => {
      await this.writer?.disconnect();
      this.writer = undefined;
      this.names = undefined;
    });
  }
}
