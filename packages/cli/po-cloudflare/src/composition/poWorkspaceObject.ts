import type { FederationProviderConsent } from '@agimon-ai/po-core';
import type { PoWorkspaceCacheConfig, PoWorkspaceCacheKey } from '@agimon-ai/po-core/serverPlugin';
import { DurableObject } from 'cloudflare:workers';

import { DoDeadlines } from './doDeadlines';
import { defaultEdgeLogger } from './edgeLogger';
import { edgeEvent } from './eventTelemetry';
import type { PoWorkerEnv } from './poSessionObject';
import { purgePrefixesFor, r2Id, workspaceBlobKey, workspaceCacheObjectKey } from './r2Keys';
import { RunSupervisor, type RunLease, type RunOwner, type RunState, type RunUpdate } from './runSupervisor';
import { StoragePurge } from './storagePurge';
import { WorkspaceBlobRefs, type BlobRef } from './workspaceBlobRefs';
import { WorkspaceCacheIndex, type WorkspaceCacheIndexRecord, type WorkspaceCachePutMeta } from './workspaceCache';

export interface CloudWorkspaceConfig {
  web?: { template?: string; backdrop?: string };
  native?: { template?: string };
}

/** Binding-only workspace state. The network home verifies C3 and owner authority before RPC dispatch. */
export class PoWorkspaceObject extends DurableObject<PoWorkerEnv> {
  readonly #runs: RunSupervisor;
  readonly #blobs: WorkspaceBlobRefs;
  readonly #cache: WorkspaceCacheIndex;
  constructor(ctx: DurableObjectState, env: PoWorkerEnv) {
    super(ctx, env);
    this.#runs = new RunSupervisor(ctx.storage);
    this.#blobs = new WorkspaceBlobRefs(ctx.storage);
    this.#cache = new WorkspaceCacheIndex(ctx.storage);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS workspace_state (name TEXT PRIMARY KEY, value TEXT NOT NULL)');
  }

  #check(org: string, workspaceId: string) {
    r2Id(org);
    r2Id(workspaceId);
    if (this.ctx.id.toString() !== this.env.PO_WORKSPACES.idFromName(`${org}/${workspaceId}`).toString())
      throw new Error('Wrong workspace');
  }

  #purger() {
    return new StoragePurge(this.ctx.storage, this.ctx.id.toString());
  }

  #scope(org: string, workspaceId: string) {
    this.#check(org, workspaceId);
    if (this.ctx.storage.sql.exec("SELECT name FROM workspace_state WHERE name='purged'").toArray().length)
      throw new Error('Workspace deleted');
  }

  async startRun(org: string, workspaceId: string, owner: RunOwner): Promise<RunLease> {
    this.#scope(org, workspaceId);
    return this.#runs.start(org, owner, () => {
      this.#scope(org, workspaceId);
      if (
        this.ctx.storage.sql.exec('SELECT 1 FROM workspace_state WHERE name=?', 'released:' + owner.sessionId).toArray()
          .length
      )
        throw new Error('Session deleted');
    });
  }

  async updateRun(org: string, workspaceId: string, lease: RunLease, patch: RunUpdate): Promise<RunState> {
    this.#scope(org, workspaceId);
    return this.#runs.update(lease, patch);
  }

  async readRun(org: string, workspaceId: string, runId: string, owner: RunOwner): Promise<RunState> {
    this.#scope(org, workspaceId);
    return this.#runs.read(org, runId, owner);
  }

  async cancelRun(org: string, workspaceId: string, runId: string, owner: RunOwner): Promise<RunState> {
    this.#scope(org, workspaceId);
    return this.#runs.read(org, runId, owner, true);
  }

  async acquireBlobRef(org: string, workspaceId: string, sessionId: string, ref: BlobRef): Promise<void> {
    this.#scope(org, workspaceId);
    workspaceBlobKey(org, workspaceId, ref.blobId);
    if (
      this.ctx.storage.sql.exec('SELECT 1 FROM workspace_state WHERE name=?', 'released:' + sessionId).toArray().length
    )
      throw new Error('Session deleted');
    this.#blobs.acquire(sessionId, ref);
  }

  async cancelOrReleasePendingBlob(org: string, workspaceId: string, sessionId: string, ref: BlobRef): Promise<void> {
    await this.releaseBlobRefs(org, workspaceId, sessionId, [ref]);
  }

  async releaseBlobRefs(org: string, workspaceId: string, sessionId: string, refs: BlobRef[]): Promise<void> {
    this.#scope(org, workspaceId);
    if (
      this.ctx.storage.sql.exec('SELECT 1 FROM workspace_state WHERE name=?', 'released:' + sessionId).toArray().length
    )
      throw new Error('Session deleted');
    if (!Array.isArray(refs) || refs.length > 1000) throw new Error('Invalid blob release batch');
    for (const ref of refs) workspaceBlobKey(org, workspaceId, ref.blobId);
    const retired = this.#blobs.release(sessionId, refs);
    if (!retired.length) return;
    if (!this.env.PO_ARTIFACTS) throw new Error('Missing PO_ARTIFACTS');
    await this.#purger()
      .guard('PO_ARTIFACTS', this.env.PO_ARTIFACTS, sessionId)
      .delete(retired.map((id) => workspaceBlobKey(org, workspaceId, id)));
  }

  async #deleteRetiredCacheObjects(org: string, workspaceId: string, digests: string[]): Promise<void> {
    if (!digests.length || !this.env.PO_ARTIFACTS) return;
    const keys = digests.map((digest) => workspaceCacheObjectKey(org, workspaceId, digest));
    for (let i = 0; i < keys.length; i += 1000) {
      await this.env.PO_ARTIFACTS.delete(keys.slice(i, i + 1000)).catch((error: unknown) => {
        defaultEdgeLogger.warn(`[po-workspace] retired cache object delete failed: ${String(error)}`);
      });
    }
  }

  async cacheGet(
    org: string,
    workspaceId: string,
    packageName: string,
    key: PoWorkspaceCacheKey,
    idleTtlDays?: number,
    now?: number,
  ): Promise<WorkspaceCacheIndexRecord | undefined> {
    this.#scope(org, workspaceId);
    return this.#cache.get(packageName, key, idleTtlDays, now);
  }

  async cachePut(
    org: string,
    workspaceId: string,
    packageName: string,
    key: PoWorkspaceCacheKey,
    meta: WorkspaceCachePutMeta,
    limits?: PoWorkspaceCacheConfig,
    now?: number,
  ): Promise<{ retiredDigests: string[] }> {
    this.#scope(org, workspaceId);
    const retiredDigests = this.#cache.put(packageName, key, meta, limits, now);
    await this.#deleteRetiredCacheObjects(org, workspaceId, retiredDigests);
    return { retiredDigests };
  }

  async cacheInvalidate(
    org: string,
    workspaceId: string,
    packageName: string,
    key: PoWorkspaceCacheKey,
  ): Promise<{ retiredDigests: string[] }> {
    this.#scope(org, workspaceId);
    const retiredDigests = this.#cache.invalidate(packageName, key);
    await this.#deleteRetiredCacheObjects(org, workspaceId, retiredDigests);
    return { retiredDigests };
  }

  async cachePruneDigest(
    org: string,
    workspaceId: string,
    packageName: string,
    key: PoWorkspaceCacheKey,
    expectedDigest: string,
  ): Promise<{ retiredDigests: string[] }> {
    this.#scope(org, workspaceId);
    const retiredDigests = this.#cache.pruneDigest(packageName, key, expectedDigest);
    await this.#deleteRetiredCacheObjects(org, workspaceId, retiredDigests);
    return { retiredDigests };
  }

  async read(
    org: string,
    workspaceId: string,
  ): Promise<{ config: CloudWorkspaceConfig; consents: FederationProviderConsent[] }> {
    return edgeEvent(this.env, this.ctx, 'workspace', 'rpc', () => this.#read(org, workspaceId));
  }

  async #read(org: string, workspaceId: string) {
    this.#scope(org, workspaceId);
    const rows = this.ctx.storage.sql
      .exec<{ name: string; value: string }>('SELECT name,value FROM workspace_state')
      .toArray();
    return {
      config: JSON.parse(rows.find((row) => row.name === 'config')?.value ?? '{}') as CloudWorkspaceConfig,
      consents: rows
        .filter((row) => row.name.startsWith('consent:'))
        .map((row) => JSON.parse(row.value) as FederationProviderConsent),
    };
  }

  async configure(org: string, workspaceId: string, config: CloudWorkspaceConfig): Promise<void> {
    this.#scope(org, workspaceId);
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO workspace_state(name,value) VALUES (?,?)',
      'config',
      JSON.stringify(config),
    );
  }

  async consent(org: string, workspaceId: string, consent: FederationProviderConsent): Promise<void> {
    this.#scope(org, workspaceId);
    if (consent.workspaceId !== workspaceId) throw new Error('Wrong workspace');
    this.ctx.storage.sql.exec(
      'INSERT OR REPLACE INTO workspace_state(name,value) VALUES (?,?)',
      `consent:${JSON.stringify([consent.providerHostId, consent.packageName])}`,
      JSON.stringify(consent),
    );
  }

  async revoke(org: string, workspaceId: string, hostId: string, packageName: string): Promise<void> {
    this.#scope(org, workspaceId);
    this.ctx.storage.sql.exec(
      'DELETE FROM workspace_state WHERE name=?',
      `consent:${JSON.stringify([hostId, packageName])}`,
    );
  }

  /** Cleanup remains callable after the workspace fence. Cancelled rows retain ambiguous deletes for retry. */
  async releaseSessionBlobs(
    org: string,
    workspaceId: string,
    sessionId: string,
    pending: BlobRef[] = [],
  ): Promise<void> {
    this.#check(org, workspaceId);
    r2Id(sessionId);
    const { sql } = this.ctx.storage;
    if (!Array.isArray(pending) || pending.length > 128) throw new Error('Invalid pending blob batch');
    for (const ref of pending) workspaceBlobKey(org, workspaceId, ref.blobId);
    const purger = this.#purger();
    const requireSettlement = () => {
      if (purger.hasUnresolvedDelete(sessionId)) throw new Error('Workspace blob delete unresolved');
    };
    if (
      sql.exec("SELECT 1 FROM workspace_state WHERE name='purged' AND value='true'").toArray().length &&
      purger.status()?.status === 'complete'
    )
      return;
    sql.exec("INSERT OR IGNORE INTO workspace_state(name,value) VALUES (?, 'true')", 'released:' + sessionId);
    this.#runs.release(sessionId);
    if (pending.length) this.#blobs.release(sessionId, pending);
    for (;;) {
      const refs = sql
        .exec<{ blobId: string; acquisitionGen: number }>(
          'SELECT blob_id AS blobId, acquisition_gen AS acquisitionGen FROM workspace_blob_session_refs WHERE session_id=? LIMIT 128',
          sessionId,
        )
        .toArray();
      if (!refs.length) break;
      this.#blobs.release(sessionId, refs);
    }
    // A fenced workspace owns the final physical sweep after its children drain.
    if (purger.fenced()) return requireSettlement();
    for (;;) {
      const retired = sql
        .exec<{ blob_id: string }>(
          'SELECT blob_id FROM workspace_blob_cancelled JOIN workspace_blob_refs USING(blob_id) WHERE session_id=? AND ref_count=0 LIMIT 128',
          sessionId,
        )
        .toArray();
      if (!retired.length) return requireSettlement();
      if (!this.env.PO_ARTIFACTS) throw new Error('Missing PO_ARTIFACTS');
      await purger
        .guard('PO_ARTIFACTS', this.env.PO_ARTIFACTS, sessionId)
        .delete(retired.map((row) => workspaceBlobKey(org, workspaceId, row.blob_id)));
      requireSettlement();
      for (const row of retired)
        sql.exec('DELETE FROM workspace_blob_cancelled WHERE session_id=? AND blob_id=?', sessionId, row.blob_id);
    }
  }

  #pending?: Promise<void>;
  async purge(org: string, workspaceId: string, sessionIds: string[]): Promise<void> {
    this.#check(org, workspaceId);
    const ids = [...new Set(sessionIds.map(r2Id))].sort();
    const target = JSON.stringify({ org, workspaceId, ids });
    const { sql } = this.ctx.storage;
    const saved = sql
      .exec<{ value: string }>("SELECT value FROM workspace_state WHERE name='purged'")
      .toArray()[0]?.value;
    if (saved === 'true' && this.#purger().status()?.status === 'complete') return;
    if (saved && saved !== 'true' && saved !== target) throw new Error('Workspace purge target mismatch');
    sql.exec("INSERT OR REPLACE INTO workspace_state(name,value) VALUES ('purged',?)", target);
    this.#purger().begin();
    return (this.#pending ??= this.#drain(org, workspaceId, ids).finally(() => {
      this.#pending = undefined;
    }));
  }

  override async alarm(): Promise<void> {
    const saved = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM workspace_state WHERE name='purged'")
      .toArray()[0]?.value;
    if (!saved) return this.#runs.alarm();
    if (saved === 'true') return;
    const { org, workspaceId, ids } = JSON.parse(saved);
    await this.purge(org, workspaceId, ids);
  }

  async #drain(org: string, workspaceId: string, ids: string[]) {
    const deadlines = new DoDeadlines(this.ctx.storage);
    const schedule = (at: number) => deadlines.reconcile({ purge: at, 'workspace-sync': null });
    await schedule(Date.now() + 30000);
    const hosted = this.env.PO_CLOUD_MODE !== 'signed-in';
    const sessions = this.env.PO_SESSIONS;
    const { sql } = this.ctx.storage;
    const start = Number(
      sql.exec("SELECT value FROM workspace_state WHERE name='purge-position'").toArray()[0]?.value ?? 0,
    );
    if (!Number.isSafeInteger(start) || start < 0 || start > ids.length)
      throw new Error('Invalid workspace purge position');
    for (let i = start; i < ids.length; i++) {
      if (i - start >= 32) throw new Error('Workspace purge pending');
      const id = ids[i];
      const name = (hosted ? 'v2/' : '') + org + '/' + workspaceId + '/' + id;
      const session = sessions.get(sessions.idFromName(name));
      if (hosted) {
        const rpc = session as unknown as {
          purgeHostedSession(org: string, workspace: string, id: string): Promise<string>;
        };
        const result = await rpc.purgeHostedSession(org, workspaceId, id);
        if (!['already-purged', 'purged'].includes(result)) throw new Error('Session purge incomplete');
      } else await session.purgeTenantSession(org, workspaceId, id);
      sql.exec("INSERT OR REPLACE INTO workspace_state(name,value) VALUES ('purge-position',?)", String(i + 1));
    }
    const prefixes = purgePrefixesFor(hosted ? 'v2' : 'v1', hosted ? 'hosted' : 'signed-in', 'workspace', {
      orgId: org,
      workspaceId,
    });
    if (hosted) {
      const ns = this.env.PO_OWNER;
      await ns.get(ns.idFromName('org:' + org)).drainJobRefs(org, workspaceId);
    }
    const cleanup = () => {
      this.#runs.purge();
      this.#blobs.purge();
      this.#cache.purge();
      this.ctx.storage.sql.exec('DELETE FROM workspace_state');
      this.ctx.storage.sql.exec("INSERT INTO workspace_state(name,value) VALUES ('purged','true')");
    };
    const purger = this.#purger();
    // Repair a receipt written before local cleanup by an older writer.
    if (purger.status()?.status === 'complete') this.ctx.storage.transactionSync(cleanup);
    const step = () => purger.step(prefixes, this.env, schedule, hosted ? undefined : 'v1-workspace', cleanup);
    let result = await step();
    for (let i = 1; result.status === 'pending' && i < 3; i++) result = await step();
    if (result.status !== 'complete') throw new Error('Workspace purge pending');
    await deadlines.reconcile({ purge: null, 'workspace-sync': null });
  }
}
