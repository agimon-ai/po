import { openPortableNamespace, type ScopedPoDbNamespace, type ScopedPoDbSessionHook } from '@agimon-ai/po-db';
import type { SqliteDatabase } from '@agimon-ai/po-persist/sqlite';
import { sql, desc, count, eq } from 'drizzle-orm';

import migrations from '../../../generated/migrations.sqlite';
import models from '../../../generated/models.sqlite';
import type { SessionMcpCall, SessionMcpInvocation } from '../../types/sessionMcpActivity';
import { SESSION_MCP_HISTORY_PAGE_SIZE, sessionMcpCallRecord } from './calls';
import type { ActivityModel } from './model';
import type { SessionMcpHistory } from './type';

const [activityMigration] = migrations;
/**
 * The call ledger in a database the host owns, such as a Durable Object's: its calls share that database with
 * the host's other tables, so closing the ledger never closes the database. Saves are queued in call order and
 * a failed one is reported by the next `read`, since `record` cannot wait for a database.
 */
export async function createPortableSessionMcpActivityStore(database: SqliteDatabase | ScopedPoDbNamespace) {
  const namespace = 'query' in database ? database : await openPortableNamespace(database, activityMigration, models);
  const unhook = await namespace.onSessionRemoved(removeActivitySession);
  try {
    return await bindActivity(namespace, unhook);
  } catch (error) {
    unhook();
    throw error;
  }
}

export const removeActivitySession: ScopedPoDbSessionHook = async (sessionId, tx) => {
  const q = tx.query<ActivityModel>('activity');
  const where = eq(q.tables.calls.session_id, sessionId);
  await q.db.delete(q.tables.calls).where(where);
};

async function bindActivity(database: ScopedPoDbNamespace, unhook: () => void) {
  // A restart cannot truthfully keep an in-flight call marked as running.
  const q = database.query<ActivityModel>('activity');
  const t = q.tables.calls;
  const select = () => q.db.select().from(q.tables.calls).orderBy(desc(t.sequence));
  const unfinished = await select().where(eq(t.status, 'running'));
  for (const row of unfinished) {
    const record = JSON.parse(row.record) as SessionMcpCall;
    const set = {
      status: 'interrupted',
      record: JSON.stringify({ ...record, status: 'interrupted', finishedAt: Date.now() }),
    };
    const where = sql`id=${row.id} AND status='running'`;
    await q.db.update(q.tables.calls).set(set).where(where);
  }
  let closed = false;
  let failure: Error | undefined;
  let queue: Promise<void> = Promise.resolve();
  return {
    record(workspaceId: string, sessionId: string, clientName: string, invocation: SessionMcpInvocation): void {
      if (closed) throw new Error('MCP activity store closed');
      const record = sessionMcpCallRecord(clientName, invocation);
      queue = queue
        .then(async () => {
          const set = { status: record.status, record: JSON.stringify(record) };
          const values = { ...set, id: invocation.id, workspace_id: workspaceId, session_id: sessionId };
          const setWhere = sql`${t.workspace_id}=excluded.workspace_id AND ${t.session_id}=excluded.session_id`;
          await q.db
            .insert(q.tables.calls)
            .values(values)
            .onConflictDoUpdate({ target: q.tables.calls.id, set, setWhere });
        })
        .catch((error: unknown) => {
          failure = new Error('MCP call history could not be saved. Check the host storage.', { cause: error });
        });
    },
    async read(workspaceId: string, sessionId: string, before?: number): Promise<SessionMcpHistory> {
      await queue;
      if (failure) throw failure;
      const owner = sql`workspace_id=${workspaceId} AND session_id=${sessionId}`;
      const rows = await select()
        .where(sql`${owner} AND sequence<${before ?? Number.MAX_SAFE_INTEGER}`)
        .limit(SESSION_MCP_HISTORY_PAGE_SIZE + 1);
      const calls = rows.slice(0, SESSION_MCP_HISTORY_PAGE_SIZE).map((row) => ({
        ...(JSON.parse(row.record) as Omit<SessionMcpCall, 'sequence'>),
        sequence: Number(row.sequence),
      }));
      const [summary] = await q.db.select({ total: count() }).from(q.tables.calls).where(owner);
      return {
        calls,
        total: Number(summary?.total ?? 0),
        ...(rows.length > SESSION_MCP_HISTORY_PAGE_SIZE ? { nextBefore: calls.at(-1)!.sequence } : {}),
      };
    },
    /** Waits for the saves already queued. The database stays open: it belongs to the host. */
    async close(): Promise<void> {
      closed = true;
      await queue;
      unhook();
    },
  };
}

export type PortableSessionMcpActivityStore = Awaited<ReturnType<typeof createPortableSessionMcpActivityStore>>;
