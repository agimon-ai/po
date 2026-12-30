import type { AuditStoreMutation } from '@agimon-ai/po-core/serverPlugin';
import { createPoDb, migrationRunner } from '@agimon-ai/po-db';
import { createPostgresDbAdapter } from '@agimon-ai/po-db-postgres';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { expect, it } from 'vitest';

import bundles, { models } from '../../generated/migrations';
const [contribution] = bundles;
import { AUDIT_TRAIL_OWNER_PACKAGE, createAuditStore } from '../../src/services/auditStore';

const testUrl = process.env.PO_TEST_POSTGRES_URL;

it.skipIf(!testUrl)(
  'preserves tenant histories across a cold PostgreSQL store restart',
  async () => {
    if (!testUrl) throw new Error('Expected an isolated PostgreSQL test URL');
    const schema = `audit_${crypto.randomUUID().replaceAll('-', '')}`;
    const open = async () => {
      const adapter = createPostgresDbAdapter({ connectionString: testUrl });
      return createPoDb({ connection: await adapter.open({ kind: 'remote', schema }, {} as never) });
    };
    const migrations = [
      {
        ownerPackage: AUDIT_TRAIL_OWNER_PACKAGE,
        required: true,
        contributions: [contribution],
        models: models.postgres,
      },
    ];
    const owner = { ownerPackage: AUDIT_TRAIL_OWNER_PACKAGE };
    const resource = { kind: 'workspace.file', scope: 'shared', id: 'src/app.ts' };
    const mutations = ['alpha', 'beta'].map((tenant): AuditStoreMutation => ({
      partition: `ws:${tenant}`,
      mutationKey: 'mut-1',
      entryId: `entry-${tenant}`,
      resource,
      actor: { kind: 'assistant', sessionId: `session-${tenant}` },
      action: 'update',
      producer: 'po-edit',
      occurredAt: 1_700_000_000_000,
    }));

    let db = await open();
    try {
      expect(await migrationRunner(db, migrations).apply()).toMatchObject([{ committed: true }]);
      const writer = createAuditStore(scopedNamespace(db.namespace(contribution.prefix, owner)));
      for (const mutation of mutations) await writer.append(mutation);
      const calendar = { kind: 'calendar.event', scope: 'workspace:alpha', id: 'event-1' };
      await writer.append({ ...mutations[0]!, entryId: 'calendar-1', resource: calendar, producer: 'po-calendar' });
      await db.close();

      db = await open();
      expect(await migrationRunner(db, migrations).plan()).toMatchObject([{ pending: [] }]);
      // A plan only reads. A server admits the models itself when it mounts the package.
      db.admitModels(AUDIT_TRAIL_OWNER_PACKAGE, models.postgres);
      const restarted = createAuditStore(scopedNamespace(db.namespace(contribution.prefix, owner)));
      expect((await restarted.history({ partition: 'ws:alpha', resource: calendar, limit: 1 })).entries).toMatchObject([
        { entryId: 'calendar-1', actor: { sessionId: 'session-alpha' } },
      ]);
      expect((await restarted.history({ partition: 'ws:beta', resource: calendar, limit: 1 })).entries).toEqual([]);
      for (const { partition, entryId, actor, occurredAt } of mutations) {
        const page = await restarted.history({ partition, resource, limit: 10 });
        expect(page.entries).toMatchObject([{ entryId, actor, occurredAt }]);
      }
    } finally {
      try {
        await db.connection.exec(`DROP SCHEMA "${schema}" CASCADE`);
      } finally {
        await db.close();
      }
    }
  },
  30_000,
);
