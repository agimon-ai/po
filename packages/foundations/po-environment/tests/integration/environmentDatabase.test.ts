import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { expect, it } from 'vitest';

import { createEnvironmentGrants } from '../../src/services/environmentGrants';
import { createEnvironmentStore, removeEnvironmentSession } from '../../src/services/environmentStore';
import { environmentNamespace } from '../support/database';
import { prepareDatabase } from '../support/database';

it.each(['sqlite', 'postgres'])(
  'preserves catalog, transaction fences and purge replay on %s',
  async (dialect) => {
    const db = await createTestPoDb(dialect === 'postgres' ? await openPgliteConnection() : ':memory:');
    try {
      await prepareDatabase(db);
      const namespace = environmentNamespace(db);
      const store = createEnvironmentStore({
        db: () => namespace,
        randomId: () => 'work',
        verifyUnused: async () => true,
      });
      const identity = await store.hostIdentity();
      expect(identity).toMatch(/^[0-9a-f]{32}$/);
      await store.createProfile({ key: 'work', label: 'Work', expectedRevision: 1 });
      await store.updateProfile('work', { label: 'Office', expectedRevision: 2 });
      const request = { sessionId: 's', requestId: 'r', profileId: 'work', expectedGeneration: 1 };
      expect(await store.switchSession(request)).toMatchObject({ ok: true, generation: 2 });
      await prepareDatabase(db);
      expect(await store.hostIdentity()).toBe(identity);
      expect(await store.resolve('s')).toMatchObject({ profile: { label: 'Office' }, generation: 2 });
      await expect(
        db.connection.transaction(async (tx) => {
          await tx.run('DELETE FROM agimon_ai_po_environ_a7fc5b51_session');
          await tx.run('UPDATE agimon_ai_po_environ_a7fc5b51_state SET document=?', '{"version":1}');
        }),
      ).rejects.toThrow();
      expect((await store.resolve('s')).source).toBe('session');
      const address = { caller: 'test', key: 'enabled', profileId: 'work' };
      store.settings.declare('test', [{ key: 'enabled', type: 'boolean', label: 'Enabled' }]);
      await store.settings.write(address, 0, false);
      expect(await store.settings.read(address)).toEqual({ revision: 1, value: false });
      await store.settings.write(address, 1, undefined);
      await store.writeVariables('default', 0, [{ name: 'DEBUG', value: 'default' }]);
      expect(await store.resolveVariables('s')).toEqual({});
      await store.writeVariables('work', 0, [{ name: 'DEBUG', value: 'work' }]);
      expect(await store.resolveVariables('s')).toEqual({ DEBUG: 'work' });
      expect(await store.resolveVariables('other')).toEqual({ DEBUG: 'default' });
      const binding = {
        hostId: identity,
        workspaceId: 'w',
        sessionId: 's',
        caller: 'test',
        generation: 2,
        targetId: 'work',
        sourceId: 'default',
        holderId: 'device',
        namespace: 'test',
        key: 'key',
        purpose: 'use',
        destination: 'local',
        expiresAt: Date.now() + 60000,
      };
      await db.connection.run(
        "INSERT INTO agimon_ai_po_environ_a7fc5b51_grant(request_id,host_id,workspace_id,session_id,caller,generation,target_id,source_id,holder_id,namespace,key,purpose,destination,expires_at,revision,state) VALUES ('grant',?,?,?,?,?,?,?,?,?,?,?,?,?,1,'pending')",
        ...Object.values(binding),
      );
      const grants = createEnvironmentGrants(store);
      expect(await grants.find(binding)).toMatchObject({ ...binding, requestId: 'grant' });
      await db.notifySessionRemoved('s');
      const stop = await namespace.onSessionRemoved(removeEnvironmentSession);
      expect(await grants.list(identity)).toEqual([]);
      expect(await store.readSwitch(request)).toMatchObject({ ok: false });
      expect((await store.resolve('s')).source).toBe('default');
      await store.setSession('s', 'work', 1);
      await db.notifySessionRemoved('s');
      stop();
      await expect(store.deleteProfile('work', 3)).rejects.toMatchObject({ kind: 'refused' });
      await store.writeVariables('work', 1, []);
      expect((await store.deleteProfile('work', 3)).deleted).toHaveLength(1);
    } finally {
      await db.close();
    }
  },
  30000,
);
