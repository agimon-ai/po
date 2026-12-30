import type { DoFileStorage } from './doFileSystem';
import { r2Id } from './r2Keys';

/** Org-local purge protocol. Only the trusted disposal consumer may publish a verified receipt.
 * Never infer settlement from a timeout, cancellation request or missing backend. */
export function drainJobReferences(storage: DoFileStorage, org: string, workspace = '', session = '') {
  r2Id(org);
  if (workspace) r2Id(workspace);
  if (session) {
    r2Id(session);
    if (!workspace) throw new Error('Missing job workspace');
  }
  const { sql } = storage;
  const pending = storage.transactionSync(() => {
    sql.exec(
      'CREATE TABLE IF NOT EXISTS org_job_fences(workspace TEXT NOT NULL,session TEXT NOT NULL,PRIMARY KEY(workspace,session))',
    );
    sql.exec('INSERT OR IGNORE INTO org_job_fences(workspace,session) VALUES(?,?)', workspace, session);
    sql.exec(
      'CREATE TABLE IF NOT EXISTS org_job_refs(job_id TEXT PRIMARY KEY,workspace TEXT NOT NULL,session TEXT NOT NULL,cancel_requested INTEGER NOT NULL DEFAULT 0,verified_disposal TEXT)',
    );
    sql.exec('CREATE INDEX IF NOT EXISTS org_job_target ON org_job_refs(workspace,session,job_id)');
    const where = session ? 'workspace=? AND session=?' : workspace ? 'workspace=?' : '1';
    const args = session ? [workspace, session] : workspace ? [workspace] : [];
    sql.exec(
      'UPDATE org_job_refs SET cancel_requested=1 WHERE job_id IN (SELECT job_id FROM org_job_refs WHERE ' +
        where +
        ' AND cancel_requested=0 LIMIT 64)',
      ...args,
    );
    sql.exec(
      'DELETE FROM org_job_refs WHERE job_id IN (SELECT job_id FROM org_job_refs WHERE ' +
        where +
        ' AND length(trim(verified_disposal))>0 LIMIT 64)',
      ...args,
    );
    return sql.exec('SELECT 1 FROM org_job_refs WHERE ' + where + ' LIMIT 1', ...args).toArray().length;
  });
  if (pending) throw new Error('Job disposal pending');
}
