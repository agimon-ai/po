/// <reference types="@cloudflare/workers-types" />
import { DurableObject } from 'cloudflare:workers';

import { purgePrefixesFor, type PurgeScope } from '../../../src/composition/r2Keys';
import { StoragePurge } from '../../../src/composition/storagePurge';

type Buckets = { PO_ARTIFACTS: R2Bucket; PO_REGISTRIES: R2Bucket };
export class PurgeProbe extends DurableObject<Buckets> {
  async fetch(request: Request) {
    const { mode, scope, artifacts, registries, crash, lateKey } = await request.json<{
      mode: 'hosted' | 'signed-in' | 'bearer';
      scope: PurgeScope;
      artifacts: string[];
      registries: string[];
      crash?: string;
      lateKey: string;
    }>();
    const prefixes = purgePrefixesFor(mode === 'hosted' ? 'v2' : 'v1', mode, scope, {
      orgId: 'o',
      ownerDoId: 'd',
      personKey: 'p',
      memberId: 'm',
      incarnation: 1,
      workspaceId: 'w',
      sessionId: 's',
    });
    const { storage } = this.ctx;
    const open = () => new StoragePurge(storage, this.ctx.id.toString());
    const schedule = async (at: number) => storage.kv.put('retry', at);
    const { PO_ARTIFACTS, PO_REGISTRIES } = this.env;
    for (const key of artifacts) await PO_ARTIFACTS.put(key, key);
    for (const key of registries) await PO_REGISTRIES.put(key, key);
    open().begin();
    if (crash) {
      // Persist the post-crash state directly: no live dispatch and no known settlement bound.
      storage.sql.exec(
        'INSERT INTO active_physical_ops(tenant,id,kind,bucket) VALUES (?,?,?,?)',
        this.ctx.id.toString(),
        'lost',
        crash,
        'PO_ARTIFACTS',
      );
      await storage.sync();
    }
    const missing = [];
    for (const bucket of new Set(prefixes.map((p) => p.bucket))) {
      storage.kv.delete('retry');
      try {
        await open().step(prefixes, bucket === 'PO_ARTIFACTS' ? { PO_REGISTRIES } : { PO_ARTIFACTS }, schedule);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'Missing purge bucket') throw error;
        if (storage.kv.get('retry') && open().status()?.status === 'pending') missing.push(bucket);
      }
    }
    for (let i = 0; i < 24; i++) {
      const result = await open().step(prefixes, this.env, schedule);
      if (result.status === 'complete') break;
      if (crash && i === 8) {
        if (await PO_ARTIFACTS.head(lateKey)) throw new Error('Initial sweep failed');
        await PO_ARTIFACTS.put(lateKey, 'late arrival');
      }
    }
    async function keys(bucket: R2Bucket) {
      const page = await bucket.list();
      if (page.truncated) throw new Error('Incomplete inventory');
      return page.objects.map((o) => o.key);
    }
    return Response.json({
      missing,
      artifacts: await keys(PO_ARTIFACTS),
      registries: await keys(PO_REGISTRIES),
      tenant: this.ctx.id.toString(),
      status: open().status(),
      replay: open().begin(),
      progress: storage.sql.exec('SELECT * FROM purge_progress').one(),
      ops: storage.sql.exec('SELECT kind FROM active_physical_ops').toArray(),
    });
  }
}
export default {
  fetch(request: Request, env: { TEST: DurableObjectNamespace<PurgeProbe> }) {
    return env.TEST.getByName('probe').fetch(request);
  },
};
