/// <reference types="@cloudflare/workers-types" />
import 'reflect-metadata';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { Workspace } from '@cloudflare/computer';

import { SessionComputer } from '../../src/composition/computer';
import { completeWorkspaceSync, PoSessionObject } from '../../src/composition/poSessionObject';
import { SessionDeadlines } from '../../src/composition/sessionDeadlines';
import { VfsSync } from '../../src/composition/vfsSync';
import { testSupervisor } from './supervisor';

const scope = { org: 'one', workspace: 'ws', session: 's' };
export class WorkspaceProbe extends PoSessionObject {
  protected override storageLayout() {
    return 'v2' as const;
  }
  override async fetch(request: Request) {
    const route = new URL(request.url).pathname;
    const { storage } = this.ctx;
    const alarms = new SessionDeadlines(storage);
    let failed = false;
    try {
      if (route === '/alarm') {
        await alarms.set('workspace-sync', Date.now());
        await this.alarm();
      } else {
        const { fs } = new Workspace({ storage });
        storage.kv.put('vfs-scope', scope);
        const sync = new VfsSync(storage, this.env.PO_ARTIFACTS!, scope);
        await fs.mkdir('/workspace', { recursive: true });
        for (let i = 0; i < (route === '/limit' ? 128 : 10); i++) await fs.writeFile('/workspace/' + i, route);
        if (route === '/seed' || route === '/fail')
          storage.sql.exec(
            "CREATE TRIGGER fail BEFORE INSERT ON po_vfs_backups BEGIN SELECT RAISE(ABORT,'backup failed'); END",
          );
        if (route === '/seed') {
          if (new URL(request.url).search === '?owner')
            await storage.put('po-computer-owner', { sessionId: scope.session });
          await alarms.set('workspace-sync', Date.now() + 30000);
          return Response.json(true);
        }
        const computer = new SessionComputer({
          supervisor: testSupervisor,
          storage,
          syncWorkspace: () => completeWorkspaceSync(alarms, sync),
          runtime: {
            async exec() {
              return Object.assign(
                new ReadableStream<{ name: 'exit'; code: number }>({
                  start(controller) {
                    controller.enqueue({ name: 'exit', code: 0 });
                    controller.close();
                  },
                }),
                { kill: async () => {} },
              );
            },
          },
          account: {
            reserve: async (_, paidUntil) => ({ ok: true, used: 0, limit: 7200, open: 1, openLimit: 2, paidUntil }),
            seconds: async () => ({ used: 0, limit: 7200 }),
            slot: async () => ({ ok: true, open: 1, limit: 2 }),
          },
          log: () => {},
          disconnect: async () => {},
          destroy: async () => {},
        });
        const result = await computer.exec('test', undefined, BACKGROUND_CONTEXT);
        if (!result.ok || result.value.exitCode !== 0) throw new Error('Expected successful command');
      }
    } catch (error) {
      if (!String(error).includes(route === '/limit' ? 'Workspace backup pending' : 'backup failed')) throw error;
      failed = true;
      storage.sql.exec('DROP TRIGGER IF EXISTS fail');
    }
    const retry = await alarms.get('workspace-sync');
    const dirty = storage.sql.exec('SELECT * FROM po_vfs_journal WHERE dirty=1').toArray().length;
    const verified = storage.sql
      .exec('SELECT * FROM po_vfs_backups JOIN po_vfs_journal USING(path,vfs_rev)')
      .toArray().length;
    return Response.json({
      failed,
      dirty,
      verified,
      armed: !!retry && retry > Date.now() && (await storage.getAlarm()) === retry,
    });
  }
}
export default {
  fetch(request: Request, env: { PROBE: DurableObjectNamespace }) {
    return env.PROBE.get(env.PROBE.idFromName(new URL(request.url).search || 'completion')).fetch(request.url);
  },
};
