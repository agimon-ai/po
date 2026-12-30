import { expect, it } from 'vitest';

import { createEnvironmentStore } from '../../../src/services/environmentStore';
import { environmentNamespace } from '../../support/database';
import { environmentDatabase } from '../../support/database';

it('keeps typed overrides, tombstones and revision fences independent', async () => {
  const db = await environmentDatabase();
  try {
    const store = createEnvironmentStore({ db: () => environmentNamespace(db), randomId: () => 'work' });
    await store.createProfile({ key: 'work', label: 'Work', expectedRevision: 1 });
    const s = store.settings;
    const dispose = s.declare('reports', [
      { key: 'enabled', type: 'boolean', label: 'Enabled' },
      { key: 'name', type: 'string', label: 'Name' },
      { key: 'count', type: 'number', label: 'Count' },
    ]);
    const address = { caller: 'reports', profileId: 'work', key: 'enabled' };
    await s.write({ ...address, profileId: 'default' }, 0, true);
    expect(await s.lookup(address)).toEqual({ value: true, revision: 1, sourceId: 'default' });
    for (const [key, value] of [
      ['enabled', false],
      ['name', ''],
      ['count', 0],
    ] as const) {
      expect(await s.write({ ...address, key }, 0, value)).toEqual({ value, revision: 1 });
      expect(await s.lookup({ ...address, key })).toEqual({ value, revision: 1, sourceId: 'work' });
    }
    await expect(s.write(address, 1, 'true')).rejects.toThrow();
    await expect(s.write(address, 1, true, 1)).rejects.toThrow();
    expect(await s.write(address, 1, undefined, 2)).toEqual({ revision: 2 });
    expect((await s.lookup(address)).sourceId).toBe('default');
    await expect(s.write(address, 0, true)).rejects.toThrow();
    await expect(s.lookup({ ...address, caller: 'other' })).rejects.toThrow();
    await db.connection.run(
      'UPDATE agimon_ai_po_environ_a7fc5b51_setting SET payload=? WHERE profile_id=? AND key=?',
      'corrupt',
      'work',
      'enabled',
    );
    await expect(s.lookup(address)).rejects.toThrow('Unreadable');
    dispose();
    await expect(s.read(address)).rejects.toThrow('declared');
  } finally {
    await db.close();
  }
});

it('reconciles an uncertain switch by exact session and request without replay', async () => {
  const db = await environmentDatabase();
  try {
    const store = createEnvironmentStore({ db: () => environmentNamespace(db) });
    const request = { sessionId: 'one', requestId: 'pick', profileId: 'default', expectedGeneration: 1 };
    const saved = await store.switchSession(request);
    expect(saved).toMatchObject({ ok: true, generation: 2 });
    expect(await store.switchSession(request)).toEqual(saved);
    expect(await createEnvironmentStore({ db: () => environmentNamespace(db) }).readSwitch(request)).toEqual(saved);
    expect(await store.switchSession({ ...request, profileId: null })).toMatchObject({ ok: false, error: 'stale' });
    expect(await store.readSwitch({ ...request, sessionId: 'two' })).toMatchObject({ ok: false, error: 'notFound' });
    expect((await store.resolve('two')).generation).toBe(1);
  } finally {
    await db.close();
  }
});
