/**
 * LogStorageService
 *
 * Service for database operations on logs using Drizzle ORM.
 * Handles CRUD operations and database initialization.
 *
 * DESIGN PATTERNS:
 * - Service pattern for business logic encapsulation
 * - Single responsibility principle
 * - Dependency injection via Effect composition root
 *
 * CODING STANDARDS:
 * - Use async/await for asynchronous operations
 * - Throw descriptive errors for error cases
 * - Keep methods focused and well-named
 * - Document complex logic with comments
 *
 * AVOID:
 * - Mixing concerns (keep focused on single domain)
 * - Direct tool implementation (services should be tool-agnostic)
 */

import type { PoLogger } from '@agimon-ai/po-contract/observability';
import * as sqliteVec from 'sqlite-vec';
import { ulid } from 'ulidx';

import type { Log, NewLog } from '../models/schema.js';
import type { QueryFilters } from '../types/log.types.js';
import { createLogSinkLogger } from '../utils/logger.js';
import { LOG_SINK_PACKAGE_NAME, resolveLogSinkInstance } from '../utils/logSinkConfig.js';
import { compactLogs, initializeRollups, initializeRotatingHead, probeRollups } from './LogRollupService.js';
import { RollupBackfill } from './rollupBackfill.js';
import { RollupBatch, pruneRollups } from './rollupFold.js';

interface LogRow {
  id: string;
  timestamp: number | bigint;
  level: string;
  message: string;
  trace_id: string | null;
  span_id: string | null;
  parent_span_id: string | null;
  service: string;
  hostname: string | null;
  pid: number | null;
  metadata: string | null;
  error_type: string | null;
  error_message: string | null;
  error_stack: string | null;
  session_id: string | null;
  workflow_run_id: string | null;
  workflow_name: string | null;
  job_name: string | null;
  job_id: string | null;
  agent_name: string | null;
  parent_session_id: string | null;
  workflow_run_key: string | null;
  workflow_id: string | null;
  workflow_workspace: string | null;
  step_name: string | null;
  phase: string | null;
  signal_type: string | null;
  duration_ms: number | null;
  created_at: number | bigint;
}

function asRows<T>(rows: unknown): T[] {
  return rows as unknown as T[];
}

export type SqliteInputValue = null | number | bigint | string | ArrayBufferView;

export interface SqliteStatement {
  all(...params: SqliteInputValue[]): Record<string, unknown>[];
  get(...params: SqliteInputValue[]): Record<string, unknown> | undefined;
  iterate(...params: SqliteInputValue[]): IterableIterator<Record<string, unknown>>;
  run(...params: SqliteInputValue[]): { changes: number | bigint; lastInsertRowid: number | bigint };
}

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
  loadExtension(file: string, entrypoint?: string): void;
}

export interface LogStorageHost {
  readonly withHistory?: <T>(fn: (newestFirst: readonly LogStorageService[]) => Promise<T>) => Promise<T>;
  readonly rollups?: { read?: boolean; metricsPath?: string };
  readonly openDatabase: (dbPath: string, options?: { readOnly?: boolean; allowExtension?: boolean }) => SqliteDatabase;
  readonly stat: (filePath: string) => Promise<{ isFile(): boolean; size: number }>;
  readonly mkdir: (dirPath: string, options: { recursive: true }) => Promise<unknown>;
  readonly dirname: (filePath: string) => string;
  readonly logger?: PoLogger;
}

export class LogStorageService {
  private backfill?: RollupBackfill;
  private decode = (row: Record<string, unknown>) => this.mapRow(row as unknown as LogRow);
  private rollupsReady = false;

  async withHistory<T>(fn: (newestFirst: readonly LogStorageService[]) => Promise<T>): Promise<T> {
    if (!this.host?.withHistory) throw new Error('Raw history unavailable');
    return this.host.withHistory(fn);
  }
  hasSharedMetrics() {
    return !!this.host?.rollups?.metricsPath;
  }
  canReadRollups(): boolean {
    return this.rollupsReady && this.host?.rollups?.read === true;
  }

  private sqlite: SqliteDatabase | null = null;
  private embeddingWriter: ((logs: Log[]) => Promise<void>) | null = null;
  private databasePath: string | null = null;
  private useInMemory = false;
  private readonly logger: PoLogger;

  constructor(private readonly host?: LogStorageHost) {
    this.logger = host?.logger ?? createLogSinkLogger();
  }
  private requireHost(): LogStorageHost {
    if (!this.host) {
      throw new Error('LogStorageService requires a LogStorageHost; provide LogSinkHostTag with storage capabilities.');
    }
    return this.host;
  }

  setEmbeddingWriter(writer: (logs: Log[]) => Promise<void>): void {
    this.embeddingWriter = writer;
  }

  /** Open retained logs without creating files, migrating schema, or enabling writers. SQLite may coordinate WAL sidecars. */
  async openReadOnlyDatabase(dbPath: string): Promise<void> {
    if (this.sqlite) throw new Error('Database is already open.');
    const host = this.requireHost();
    if (!(await host.stat(dbPath)).isFile()) throw new Error('Log database path is not a file.');
    const sqlite = host.openDatabase(dbPath, { readOnly: true });
    try {
      sqlite.prepare('SELECT id, timestamp, message FROM logs LIMIT 0').all();
      sqlite.exec(
        'PRAGMA busy_timeout = 5000; PRAGMA cache_size = -1024; PRAGMA mmap_size = 0; PRAGMA temp_store = FILE',
      );
      if (host.rollups?.metricsPath) {
        const path = host.rollups.metricsPath;
        if (!(await host.stat(path)).isFile()) throw new Error('Missing metrics file');
        sqlite.prepare('ATTACH DATABASE ? AS metrics').run(path);
        sqlite.exec('PRAGMA query_only=ON');
        this.rollupsReady = true;
      } else this.rollupsReady = !!host.rollups && probeRollups(sqlite);
      this.sqlite = sqlite;
      this.databasePath = dbPath;
      this.useInMemory = false;
    } catch (error) {
      sqlite.close();
      throw error;
    }
  }

  /**
   * Initialize the database with SQLite
   *
   * @param dbPath - Path to the SQLite database file
   * @param inMemory - Whether to use an in-memory database
   */
  async initializeDatabase(dbPath: string, inMemory = false): Promise<void> {
    try {
      const effectivePath = inMemory ? ':memory:' : dbPath;
      this.databasePath = effectivePath;
      this.useInMemory = inMemory;

      const host = this.requireHost();

      // Ensure parent directory exists for file-based databases
      if (!inMemory) {
        const dir = host.dirname(effectivePath);
        await host.mkdir(dir, { recursive: true });
      }

      // Create SQLite connection
      this.sqlite = host.openDatabase(effectivePath, { allowExtension: true });
      sqliteVec.load(this.sqlite);
      this.sqlite.exec(
        'PRAGMA busy_timeout = 5000; PRAGMA cache_size = -1024; PRAGMA mmap_size = 0; PRAGMA temp_store = FILE',
      );

      // Enable WAL mode for better concurrent access
      if (!inMemory && !this.hasSharedMetrics()) {
        this.sqlite.exec('PRAGMA journal_mode = WAL');
      }
      this.sqlite.exec('PRAGMA foreign_keys = ON');

      // Initialize Drizzle ORM with schema
      // Run migrations inline - create logs table with indexes
      this.sqlite.exec(`
        CREATE TABLE IF NOT EXISTS logs (
          id text PRIMARY KEY NOT NULL,
          timestamp integer NOT NULL,
          level text NOT NULL,
          message text NOT NULL,
          trace_id text,
          span_id text,
          parent_span_id text,
          service text NOT NULL,
          hostname text,
          pid integer,
          metadata text,
          error_type text,
          error_message text,
          error_stack text,
          session_id text,
          workflow_run_id text,
          workflow_name text,
          job_name text,
          job_id text,
          agent_name text,
          parent_session_id text,
          workflow_run_key text,
          workflow_id text,
          workflow_workspace text,
          step_name text,
          phase text,
          signal_type text,
          duration_ms integer,
          created_at integer NOT NULL
        )
      `);

      // Upgrade pre-existing databases: add agent-run scoping columns if missing.
      this.ensureLogColumns({
        session_id: 'text',
        workflow_run_id: 'text',
        workflow_name: 'text',
        job_name: 'text',
        job_id: 'text',
        agent_name: 'text',
        parent_session_id: 'text',
        workflow_run_key: 'text',
        workflow_id: 'text',
        workflow_workspace: 'text',
        step_name: 'text',
        phase: 'text',
        signal_type: 'text',
        duration_ms: 'integer',
      });
      // NOTE: new default files already use milliseconds. Explicit legacy paths need a separate migration.

      this.sqlite.exec('CREATE INDEX IF NOT EXISTS logs_timestamp_idx ON logs (timestamp)');
      this.sqlite.exec('CREATE INDEX IF NOT EXISTS logs_level_idx ON logs (level)');
      this.sqlite.exec('CREATE INDEX IF NOT EXISTS logs_trace_id_idx ON logs (trace_id)');
      this.sqlite.exec('CREATE INDEX IF NOT EXISTS logs_span_id_idx ON logs (span_id)');
      this.sqlite.exec('CREATE INDEX IF NOT EXISTS logs_parent_span_id_idx ON logs (parent_span_id)');
      this.sqlite.exec('CREATE INDEX IF NOT EXISTS logs_service_time_idx ON logs (service, timestamp)');
      this.sqlite.exec('DROP INDEX IF EXISTS logs_service_idx');
      this.sqlite.exec('CREATE INDEX IF NOT EXISTS logs_error_type_idx ON logs (error_type)');
      this.sqlite.exec('CREATE INDEX IF NOT EXISTS logs_session_time_idx ON logs (session_id, timestamp)');
      this.sqlite.exec('DROP INDEX IF EXISTS logs_session_id_idx');
      this.sqlite.exec('CREATE INDEX IF NOT EXISTS logs_workflow_run_id_idx ON logs (workflow_run_id)');
      this.sqlite.exec('CREATE INDEX IF NOT EXISTS logs_job_name_idx ON logs (job_name)');
      this.sqlite.exec('CREATE INDEX IF NOT EXISTS logs_agent_name_idx ON logs (agent_name)');
      this.sqlite.exec('CREATE INDEX IF NOT EXISTS logs_workflow_run_key_idx ON logs (workflow_run_key)');
      this.sqlite.exec('CREATE INDEX IF NOT EXISTS logs_workflow_workspace_idx ON logs (workflow_workspace)');
      this.sqlite.exec('CREATE INDEX IF NOT EXISTS logs_step_name_idx ON logs (step_name)');
      this.sqlite.exec('CREATE INDEX IF NOT EXISTS logs_signal_type_idx ON logs (signal_type)');

      this.sqlite.exec(`
        CREATE TABLE IF NOT EXISTS hook_tracking (
          session_id text NOT NULL,
          workspace_key text NOT NULL,
          checkpoint_id text NOT NULL,
          updated_at integer NOT NULL,
          PRIMARY KEY (session_id, workspace_key)
        )
      `);

      this.sqlite.exec(`
        CREATE TABLE IF NOT EXISTS log_embeddings (
          log_id text PRIMARY KEY NOT NULL,
          embedding text NOT NULL,
          service text NOT NULL,
          level text NOT NULL,
          created_at integer NOT NULL,
          FOREIGN KEY (log_id) REFERENCES logs(id) ON DELETE CASCADE
        ) STRICT
      `);

      this.sqlite.exec('CREATE INDEX IF NOT EXISTS log_embeddings_service_idx ON log_embeddings (service)');
      this.sqlite.exec('CREATE INDEX IF NOT EXISTS log_embeddings_level_idx ON log_embeddings (level)');
      this.sqlite.exec('CREATE INDEX IF NOT EXISTS log_embeddings_created_at_idx ON log_embeddings (created_at)');

      // Numeric time series, kept apart from `logs` because the cardinality,
      // retention and query shape all differ. `logs`-derived token metrics
      // (LogMetricsService) are a separate concept and stay where they are.
      this.sqlite.exec(`
        CREATE TABLE IF NOT EXISTS metric_points (
          id text PRIMARY KEY NOT NULL,
          timestamp integer NOT NULL,
          service text NOT NULL,
          metric text NOT NULL,
          value real NOT NULL,
          unit text,
          pid integer,
          hostname text,
          attributes text
        ) STRICT
      `);

      // Every query filters on a time window first, then narrows by metric.
      this.sqlite.exec(
        'CREATE INDEX IF NOT EXISTS metric_points_timestamp_metric_idx ON metric_points (timestamp, metric)',
      );
      this.sqlite.exec('CREATE INDEX IF NOT EXISTS metric_points_service_idx ON metric_points (service)');
      this.sqlite.exec('CREATE INDEX IF NOT EXISTS metric_points_pid_idx ON metric_points (pid)');

      // FTS5 virtual table for full-text search across log messages
      this.sqlite.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS logs_search USING fts5(
          id UNINDEXED,
          message,
          error_message,
          content='logs',
          content_rowid='rowid'
        )
      `);

      // NOTE: fresh default files get correct triggers. Explicit legacy paths need an index rebuild separately.
      // External-content FTS must remove the old tokens using its delete command.
      this.sqlite.exec(`
        CREATE TRIGGER IF NOT EXISTS logs_ai AFTER INSERT ON logs BEGIN
          INSERT INTO logs_search(rowid, id, message, error_message)
          VALUES (new.rowid, new.id, new.message, new.error_message);
        END;
      `);

      this.sqlite.exec(`
        CREATE TRIGGER IF NOT EXISTS logs_ad AFTER DELETE ON logs BEGIN
          INSERT INTO logs_search(logs_search, rowid, id, message, error_message)
          VALUES ('delete', old.rowid, old.id, old.message, old.error_message);
        END;
      `);

      this.sqlite.exec(`
        CREATE TRIGGER IF NOT EXISTS logs_au AFTER UPDATE ON logs BEGIN
          INSERT INTO logs_search(logs_search, rowid, id, message, error_message)
          VALUES ('delete', old.rowid, old.id, old.message, old.error_message);
          INSERT INTO logs_search(rowid, id, message, error_message)
          VALUES (new.rowid, new.id, new.message, new.error_message);
        END;
      `);
      this.rollupsReady = host.rollups?.metricsPath
        ? initializeRotatingHead(this.sqlite, host.rollups.metricsPath)
        : !!host.rollups && initializeRollups(this.sqlite);
      this.backfill?.stop();
      if (this.rollupsReady && !this.hasSharedMetrics()) {
        // Keep the actively updated session index pages resident during a fold.
        // This is a per-writer cache budget, not a change to the file or WAL cap.
        this.sqlite.exec('PRAGMA cache_size = -8192');
        this.backfill = new RollupBackfill(this.sqlite, this.decode, async () =>
          inMemory
            ? 0
            : host.stat(effectivePath + '-wal').then(
                (info) => info.size,
                () => 0,
              ),
        );
        this.backfill.start();
      }
    } catch (error) {
      throw new Error(`Failed to initialize database: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  /**
   * Add columns to the existing logs table when an older database is opened.
   * SQLite's `CREATE TABLE IF NOT EXISTS` does not alter an existing table, so
   * we add any missing columns idempotently based on the current schema.
   */
  private ensureLogColumns(columns: Record<string, 'text' | 'integer'>): void {
    if (!this.sqlite) {
      return;
    }

    const existing = new Set(
      (this.sqlite.prepare('PRAGMA table_info(logs)').all() as Array<{ name: string }>).map((row) => row.name),
    );

    for (const [column, type] of Object.entries(columns)) {
      if (!existing.has(column)) {
        this.sqlite.exec(`ALTER TABLE logs ADD COLUMN ${column} ${type}`);
      }
    }
  }

  /**
   * Get default database path in OS temp directory
   */
  private getDefaultDbPath(): string {
    return resolveLogSinkInstance({ packageName: LOG_SINK_PACKAGE_NAME }).dbPath;
  }

  /**
   * Check if the database has been initialized
   */
  isInitialized(): boolean {
    return this.sqlite !== null;
  }

  /**
   * Ensure database is initialized, auto-initializing with default path if needed
   */
  async ensureInitialized(): Promise<void> {
    if (!this.sqlite) {
      await this.initializeDatabase(this.getDefaultDbPath());
    }
  }

  /**
   * Convert a raw SQLite row into a log object.
   */
  private mapRow(row: LogRow): Log {
    return {
      id: row.id,
      timestamp: new Date(Number(row.timestamp)),
      level: row.level,
      message: row.message,
      traceId: row.trace_id,
      spanId: row.span_id,
      parentSpanId: row.parent_span_id,
      service: row.service,
      hostname: row.hostname,
      pid: row.pid,
      metadata: row.metadata ? JSON.parse(row.metadata) : null,
      errorType: row.error_type,
      errorMessage: row.error_message,
      errorStack: row.error_stack,
      sessionId: row.session_id,
      workflowRunId: row.workflow_run_id,
      workflowName: row.workflow_name,
      jobName: row.job_name,
      jobId: row.job_id,
      agentName: row.agent_name,
      parentSessionId: row.parent_session_id,
      workflowRunKey: row.workflow_run_key,
      workflowId: row.workflow_id,
      workflowWorkspace: row.workflow_workspace,
      stepName: row.step_name,
      phase: row.phase,
      signalType: row.signal_type ?? 'log',
      durationMs: row.duration_ms,
      createdAt: new Date(Number(row.created_at)),
    };
  }

  /**
   * Apply default values expected by the storage layer.
   */
  private prepareLogRecord(log: NewLog): Log {
    const now = new Date();

    return {
      id: log.id ?? ulid(),
      timestamp: log.timestamp ?? now,
      level: log.level,
      message: log.message,
      traceId: log.traceId ?? null,
      spanId: log.spanId ?? null,
      parentSpanId: log.parentSpanId ?? null,
      service: log.service,
      hostname: log.hostname ?? null,
      pid: log.pid ?? null,
      metadata: log.metadata ?? null,
      errorType: log.errorType ?? null,
      errorMessage: log.errorMessage ?? null,
      errorStack: log.errorStack ?? null,
      sessionId: log.sessionId ?? null,
      workflowRunId: log.workflowRunId ?? null,
      workflowName: log.workflowName ?? null,
      jobName: log.jobName ?? null,
      jobId: log.jobId ?? null,
      agentName: log.agentName ?? null,
      parentSessionId: log.parentSessionId ?? null,
      workflowRunKey: log.workflowRunKey ?? null,
      workflowId: log.workflowId ?? null,
      workflowWorkspace: log.workflowWorkspace ?? null,
      stepName: log.stepName ?? null,
      phase: log.phase ?? null,
      signalType: log.signalType ?? 'log',
      durationMs: log.durationMs ?? null,
      createdAt: log.createdAt ?? now,
    };
  }

  /**
   * Get the raw database client instance for other services.
   */
  getDatabaseClient(): SqliteDatabase {
    if (!this.sqlite) {
      throw new Error('Database not initialized. Call initializeDatabase() first.');
    }
    return this.sqlite;
  }

  /**
   * Get the raw SQLite client instance for FTS queries.
   */
  getSqliteClient(): SqliteDatabase {
    if (!this.sqlite) {
      throw new Error('Database not initialized. Call initializeDatabase() first.');
    }
    return this.sqlite;
  }

  /**
   * Get the current file-backed database path, if any.
   */
  getDatabasePath(): string | null {
    if (this.useInMemory || this.databasePath === ':memory:') {
      return null;
    }

    return this.databasePath;
  }

  /**
   * Get the current size of the SQLite database files in bytes.
   */
  async getDatabaseSizeBytes(): Promise<number | null> {
    const dbPath = this.getDatabasePath();
    if (!dbPath) {
      return null;
    }

    const host = this.requireHost();
    const filePaths = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`];
    const sizes = await Promise.all(
      filePaths.map(async (filePath) => {
        try {
          return (await host.stat(filePath)).size;
        } catch {
          return 0;
        }
      }),
    );

    return sizes.reduce((sum, size) => sum + size, 0);
  }

  /** Measure occupied pages, excluding space freed by the current retention pass. */
  async getLiveDataBytes(): Promise<number> {
    const sqlite = this.getSqliteClient();
    const { page_count } = sqlite.prepare('PRAGMA page_count').get() as { page_count: number };
    const { freelist_count } = sqlite.prepare('PRAGMA freelist_count').get() as { freelist_count: number };
    const { page_size } = sqlite.prepare('PRAGMA page_size').get() as { page_size: number };
    return (page_count - freelist_count) * page_size;
  }

  /** Delete a batch across both tables by age, including all rows tied at the cutoff. */
  async deleteOldestEntries(limit: number): Promise<number> {
    if (this.hasSharedMetrics()) throw new Error('Retire whole raw files through rotation');
    if (!Number.isInteger(limit) || limit <= 0) return 0;
    const sqlite = this.getSqliteClient();
    sqlite.exec('BEGIN IMMEDIATE');
    try {
      const { cutoff } = sqlite
        .prepare(`
        SELECT MAX(timestamp) AS cutoff FROM (
          SELECT timestamp FROM (
            SELECT timestamp FROM logs
            UNION ALL
            SELECT timestamp FROM metric_points
          ) ORDER BY timestamp LIMIT ?
        )
      `)
        .get(limit) as { cutoff: number | null };
      const logs = sqlite.prepare('DELETE FROM logs WHERE timestamp <= ?').run(cutoff);
      if (this.rollupsReady && cutoff !== null && logs.changes) pruneRollups(sqlite, cutoff, this.decode);
      const points = sqlite.prepare('DELETE FROM metric_points WHERE timestamp <= ?').run(cutoff);
      sqlite.exec('COMMIT');
      return Number(logs.changes) + Number(points.changes);
    } catch (error) {
      sqlite.exec('ROLLBACK');
      throw new Error(`Failed to delete oldest entries: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  /**
   * Compact the database after cleanup so file size shrinks on disk.
   */
  async compactDatabase(): Promise<void> {
    if (this.hasSharedMetrics()) throw new Error('Retire whole raw files through rotation');
    try {
      if (!this.sqlite) {
        throw new Error('Database not initialized');
      }

      this.sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      compactLogs(this.sqlite);
      this.sqlite.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (error) {
      throw new Error(`Failed to compact database: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  /**
   * Insert a single log entry
   *
   * @param log - Log entry to insert
   * @returns The inserted log with generated ID
   */
  async insertLog(log: NewLog): Promise<Log> {
    try {
      const [inserted] = await this.writeLogs([log]);
      return inserted;
    } catch (error) {
      throw new Error(`Failed to insert log: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  /**
   * Insert multiple log entries in a batch
   *
   * @param logEntries - Array of log entries to insert
   * @returns Array of inserted logs with generated IDs
   */
  async insertBatch(logEntries: NewLog[]): Promise<Log[]> {
    try {
      return await this.writeLogs(logEntries);
    } catch (error) {
      throw new Error(`Failed to insert batch: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }
  private async writeLogs(logEntries: NewLog[]): Promise<Log[]> {
    if (logEntries.length === 0) {
      return [];
    }

    const sqlite = this.getSqliteClient();
    const inserted = logEntries.map((log) => this.prepareLogRecord(log));
    const metadata = inserted.map((row) => (row.metadata ? JSON.stringify(row.metadata) : null));
    const batch = this.rollupsReady ? new RollupBatch() : undefined;
    const rowids: number[] = [];
    if (batch)
      for (const [index, row] of inserted.entries()) {
        batch.add(row, index, 1);
        batch.add(row, index, 15);
      }
    this.backfill?.noteWrite();
    sqlite.exec('BEGIN IMMEDIATE');

    try {
      batch?.prepare(sqlite, inserted, this.hasSharedMetrics());
      const insert = sqlite.prepare(`
          INSERT INTO logs (
            id, timestamp, level, message, trace_id, span_id, parent_span_id,
            service, hostname, pid, metadata, error_type, error_message,
            error_stack, session_id, workflow_run_id, workflow_name, job_name,
            job_id, agent_name, parent_session_id, workflow_run_key, workflow_id,
            workflow_workspace, step_name, phase, signal_type, duration_ms, created_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

      for (const [index, row] of inserted.entries()) {
        const result = insert.run(
          row.id,
          row.timestamp.getTime(),
          row.level,
          row.message,
          row.traceId,
          row.spanId,
          row.parentSpanId,
          row.service,
          row.hostname,
          row.pid,
          metadata[index],
          row.errorType,
          row.errorMessage,
          row.errorStack,
          row.sessionId,
          row.workflowRunId,
          row.workflowName,
          row.jobName,
          row.jobId,
          row.agentName,
          row.parentSessionId,
          row.workflowRunKey,
          row.workflowId,
          row.workflowWorkspace,
          row.stepName,
          row.phase,
          row.signalType,
          row.durationMs,
          row.createdAt.getTime(),
        );
        if (!result.changes) throw new Error('Log insert did not write a row');
        if (batch) rowids.push(Number(result.lastInsertRowid));
      }
      const offset = this.hasSharedMetrics()
        ? Number(
            sqlite.prepare('UPDATE metrics.rotation_metrics SET next_id=next_id+? RETURNING next_id').get(rowids.length)
              ?.next_id,
          ) - rowids.length
        : undefined;
      batch?.bindRowids(rowids, offset);
      batch?.commit(sqlite);

      sqlite.exec('COMMIT');
    } catch (error) {
      sqlite.exec('ROLLBACK');
      throw error;
    }

    await this.tryIndexEmbeddings(inserted);
    return inserted;
  }

  private async tryIndexEmbeddings(logEntries: Log[]): Promise<void> {
    if (!this.embeddingWriter || logEntries.length === 0) {
      return;
    }

    void this.embeddingWriter(logEntries).catch((error) => {
      this.logger.warn('Failed to index semantic embeddings', { error });
    });
  }

  /**
   * Query logs with filters
   *
   * @param filters - Query filters to apply
   * @returns Array of matching log entries
   */
  async queryLogs(filters: QueryFilters = {}): Promise<Log[]> {
    try {
      const sqlite = this.getSqliteClient();
      let whereSql = 'WHERE 1 = 1';
      const params: Array<string | number> = [];

      if (filters.level) {
        const levels = Array.isArray(filters.level) ? filters.level : [filters.level];
        if (levels.length === 1) {
          whereSql += ' AND level = ?';
          params.push(levels[0]);
        } else {
          whereSql += ` AND level IN (${levels.map(() => '?').join(',')})`;
          params.push(...levels);
        }
      }

      if (filters.service) {
        const services = Array.isArray(filters.service) ? filters.service : [filters.service];
        if (services.length === 1) {
          whereSql += ' AND service = ?';
          params.push(services[0]);
        } else {
          whereSql += ` AND service IN (${services.map(() => '?').join(',')})`;
          params.push(...services);
        }
      }

      if (filters.traceId) {
        whereSql += ' AND trace_id = ?';
        params.push(filters.traceId);
      }

      if (filters.spanId) {
        whereSql += ' AND span_id = ?';
        params.push(filters.spanId);
      }

      if (filters.errorType) {
        whereSql += ' AND error_type = ?';
        params.push(filters.errorType);
      }

      if (filters.sessionId) {
        whereSql += ' AND session_id = ?';
        params.push(filters.sessionId);
      }

      if (filters.workflowRunId) {
        whereSql += ' AND workflow_run_id = ?';
        params.push(filters.workflowRunId);
      }

      if (filters.workflowName) {
        whereSql += ' AND workflow_name = ?';
        params.push(filters.workflowName);
      }

      if (filters.jobName) {
        whereSql += ' AND job_name = ?';
        params.push(filters.jobName);
      }

      const equalityFilters: Array<[string, string | undefined]> = [
        ['job_id', filters.jobId],
        ['agent_name', filters.agentName],
        ['parent_session_id', filters.parentSessionId],
        ['workflow_run_key', filters.workflowRunKey],
        ['workflow_id', filters.workflowId],
        ['workflow_workspace', filters.workflowWorkspace],
        ['step_name', filters.stepName],
        ['phase', filters.phase],
      ];
      for (const [column, value] of equalityFilters) {
        if (value) {
          whereSql += ` AND ${column} = ?`;
          params.push(value);
        }
      }
      if (filters.signalType) {
        whereSql += " AND COALESCE(signal_type, 'log') = ?";
        params.push(filters.signalType);
      }

      if (filters.startTime) {
        whereSql += ' AND timestamp >= ?';
        params.push(filters.startTime.getTime());
      }

      if (filters.endTime) {
        whereSql += ' AND timestamp <= ?';
        params.push(filters.endTime.getTime());
      }

      const limit = filters.limit ?? 100;
      const offset = filters.offset ?? 0;

      const rows = asRows<LogRow>(
        sqlite
          .prepare(
            `
          SELECT *
          FROM logs
          ${whereSql}
          ORDER BY timestamp DESC
          LIMIT ?
          OFFSET ?
        `,
          )
          .all(...params, limit, offset),
      );

      return rows.map((row) => this.mapRow(row));
    } catch (error) {
      throw new Error(`Failed to query logs: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  /**
   * Delete all logs from the database
   *
   * @returns Number of deleted rows
   */
  deleteLogsThrough(cutoff?: number): number {
    if (this.hasSharedMetrics()) throw new Error('Retire whole raw files through rotation');
    const db = this.getSqliteClient();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result =
        cutoff === undefined
          ? db.prepare('DELETE FROM logs').run()
          : db.prepare('DELETE FROM logs WHERE timestamp<=?').run(cutoff);
      if (this.rollupsReady) pruneRollups(db, cutoff, this.decode);
      db.exec('COMMIT');
      return Number(result.changes);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  async deleteAllLogs(): Promise<number> {
    try {
      return this.deleteLogsThrough();
    } catch (error) {
      throw new Error(`Failed to delete all logs: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  async getHookCheckpoint(sessionId: string, workspaceKey: string): Promise<string | null> {
    try {
      const rows = asRows<{ checkpoint_id: string }>(
        this.getSqliteClient()
          .prepare(
            `
          SELECT checkpoint_id
          FROM hook_tracking
          WHERE session_id = ? AND workspace_key = ?
          LIMIT 1
        `,
          )
          .all(sessionId, workspaceKey),
      );

      return rows[0]?.checkpoint_id ?? null;
    } catch (error) {
      throw new Error(`Failed to get hook checkpoint: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  async setHookCheckpoint(sessionId: string, workspaceKey: string, checkpointId: string): Promise<void> {
    try {
      const sqlite = this.getSqliteClient();
      sqlite
        .prepare(
          `
          INSERT INTO hook_tracking (session_id, workspace_key, checkpoint_id, updated_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(session_id, workspace_key) DO UPDATE SET
            checkpoint_id = excluded.checkpoint_id,
            updated_at = excluded.updated_at
        `,
        )
        .run(sessionId, workspaceKey, checkpointId, Math.floor(Date.now() / 1000));
    } catch (error) {
      throw new Error(`Failed to set hook checkpoint: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
  }

  /**
   * Disconnect from the database
   */
  async disconnect(): Promise<void> {
    if (this.sqlite) {
      this.backfill?.stop();
      this.backfill = undefined;
      this.sqlite.close();
      this.rollupsReady = false;
      this.sqlite = null;
      this.databasePath = null;
      this.useInMemory = false;
    }
  }
}
