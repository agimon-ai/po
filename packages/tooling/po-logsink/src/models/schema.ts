/**
 * Log Sink Schema
 *
 * DESIGN PATTERNS:
 * - Schema-first design with Drizzle ORM
 * - Type inference from schema definition
 * - FTS5 virtual table for full-text search
 *
 * CODING STANDARDS:
 * - Use text() for string columns (IDs, names, messages)
 * - Use integer() for numeric columns (pids)
 * - Use integer({ mode: 'timestamp' }) for dates
 * - Use text({ mode: 'json' }) for complex objects
 * - Always define primary keys with $defaultFn for ULID generation
 * - Add indexes for foreign keys and frequently queried columns
 * - Table names should be snake_case singular
 *
 * AVOID:
 * - Storing JSON as strings without proper typing
 * - Missing indexes on foreign keys
 * - Nullable primary keys
 * - Using any for column types
 */

import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { ulid } from 'ulidx';

/**
 * Logs table schema
 *
 * Database table: logs
 */
export const logs = sqliteTable(
  'logs',
  {
    id: text('id')
      .primaryKey()
      .$defaultFn(() => ulid()),
    timestamp: integer('timestamp', { mode: 'timestamp_ms' })
      .$defaultFn(() => new Date())
      .notNull(),
    level: text('level').notNull(),
    message: text('message').notNull(),
    traceId: text('trace_id'),
    spanId: text('span_id'),
    parentSpanId: text('parent_span_id'),
    service: text('service').notNull(),
    hostname: text('hostname'),
    pid: integer('pid'),
    metadata: text('metadata', { mode: 'json' }),
    errorType: text('error_type'),
    errorMessage: text('error_message'),
    errorStack: text('error_stack'),
    // Agent-run scoping for telemetry review (set from ingest headers / resource attrs)
    sessionId: text('session_id'),
    workflowRunId: text('workflow_run_id'),
    workflowName: text('workflow_name'),
    jobName: text('job_name'),
    jobId: text('job_id'),
    agentName: text('agent_name'),
    parentSessionId: text('parent_session_id'),
    workflowRunKey: text('workflow_run_key'),
    workflowId: text('workflow_id'),
    workflowWorkspace: text('workflow_workspace'),
    stepName: text('step_name'),
    phase: text('phase'),
    signalType: text('signal_type').$defaultFn(() => 'log'),
    durationMs: integer('duration_ms'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' })
      .$defaultFn(() => new Date())
      .notNull(),
  },
  (table) => ({
    timestampIdx: index('logs_timestamp_idx').on(table.timestamp),
    levelIdx: index('logs_level_idx').on(table.level),
    traceIdIdx: index('logs_trace_id_idx').on(table.traceId),
    spanIdIdx: index('logs_span_id_idx').on(table.spanId),
    parentSpanIdIdx: index('logs_parent_span_id_idx').on(table.parentSpanId),
    serviceIdx: index('logs_service_idx').on(table.service),
    errorTypeIdx: index('logs_error_type_idx').on(table.errorType),
    sessionIdIdx: index('logs_session_id_idx').on(table.sessionId),
    workflowRunIdIdx: index('logs_workflow_run_id_idx').on(table.workflowRunId),
    jobNameIdx: index('logs_job_name_idx').on(table.jobName),
    agentNameIdx: index('logs_agent_name_idx').on(table.agentName),
    workflowRunKeyIdx: index('logs_workflow_run_key_idx').on(table.workflowRunKey),
    workflowWorkspaceIdx: index('logs_workflow_workspace_idx').on(table.workflowWorkspace),
    stepNameIdx: index('logs_step_name_idx').on(table.stepName),
    signalTypeIdx: index('logs_signal_type_idx').on(table.signalType),
  }),
);

/**
 * Type for selecting a log from database
 */
export type Log = typeof logs.$inferSelect;

/**
 * Type for inserting a log into database
 */
export type NewLog = typeof logs.$inferInsert;

/**
 * FTS5 virtual table for full-text search on logs
 *
 * This is created via raw SQL in migrations since Drizzle doesn't have
 * native FTS5 support yet. The table structure mirrors the logs table
 * for message and errorMessage fields.
 *
 * Migration SQL:
 * ```sql
 * CREATE VIRTUAL TABLE logs_search USING fts5(
 *   id UNINDEXED,
 *   message,
 *   errorMessage,
 *   content='logs',
 *   content_rowid='rowid'
 * );
 * ```
 */
export const logsSearchTableName = 'logs_search' as const;
