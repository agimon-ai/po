import { describe, expect, it } from 'vitest';

import { createProfileMemoryStore } from '../../../src/services/profileMemoryStore';
import { fixture } from './profileMemoryTestSupport';

async function setup() {
  const { database } = await fixture();
  let consent: AbortController | undefined;
  let owner = true;
  const open = (orgId = 'org', personKey = 'person', incarnation = 1) =>
    createProfileMemoryStore({
      database,
      authority: {
        orgId,
        personKey,
        incarnation,
        grant: (profile) => (profile === 'Work' ? consent?.signal : undefined),
        owner: (profile) => owner && profile === 'Work',
        async revoke() {
          consent?.abort();
          consent = undefined;
        },
      },
    });
  return {
    open,
    allow: () => {
      consent = new AbortController();
    },
    remove: () => {
      owner = false;
    },
  };
}
const input = { title: 'Notes', body: 'private' };

describe('hosted profile memory', () => {
  it('requires consent and isolates every tuple component, including source state', async () => {
    const t = await setup();
    const store = await t.open();
    expect(store.hosted!.enabled('Work')).toBe(false);
    await expect(store.write('Work', input)).rejects.toThrow('unavailable');
    await expect(t.open('org', 'person', 0)).rejects.toThrow('authority');
    t.allow();
    const entry = await store.write('Work', input);
    await store.initSource('Work', 'session', '1');
    await expect(store.read('work', entry.id)).rejects.toThrow('unavailable');
    await expect(store.list({ scope: 'user', key: 'person' })).rejects.toThrow('unavailable');
    for (const other of [await t.open('other'), await t.open('org', 'other'), await t.open('org', 'person', 2)]) {
      expect(await other.search('Work', 'private')).toEqual([]);
      expect(await other.read('Work', entry.id)).toBeUndefined();
      expect(await other.readSource('Work', 'session')).toBeUndefined();
      await expect(other.forget('Work', entry.id, 1)).rejects.toThrow('not found');
    }
    expect(await store.read('Work', entry.id)).toEqual(entry);
  });
  it('revokes use, preserves owner export, erases and fences stale extraction', async () => {
    const t = await setup();
    const store = await t.open();
    const admin = store.hosted!;
    t.allow();
    const entry = await store.write('Work', input);
    await store.initSource('Work', 's', '1');
    const grant = admin.grant('Work');
    await admin.revoke('Work');
    expect(grant?.aborted).toBe(true);
    await expect(store.list('Work')).rejects.toThrow('unavailable');
    expect((await admin.exportPage('Work')).entries).toEqual([entry]);
    await admin.erase('Work');
    t.allow();
    expect(await store.search('Work', 'private')).toEqual([]);
    expect(await store.initSource('Work', 's', '1')).toBe(true);
    expect(
      await store.commitExtraction('Work', {
        sourceKey: 's',
        expectedEpoch: 0,
        expectedCursor: '1',
        nextCursor: '2',
        entry: input,
      }),
    ).toBe(false);
    t.remove();
    await expect(admin.exportPage('Work')).rejects.toThrow('unavailable');
    await expect(admin.erase('Work')).rejects.toThrow('unavailable');
    await expect(admin.revoke('Work')).rejects.toThrow('unavailable');
  });
});

it('rolls a write back when consent changes before commit', async () => {
  const { database } = await fixture();
  const controller = new AbortController();
  const store = await createProfileMemoryStore({
    database,
    id: () => {
      controller.abort();
      return 'entry';
    },
    authority: {
      orgId: 'org',
      personKey: 'person',
      incarnation: 1,
      owner: () => true,
      grant: () => controller.signal,
      async revoke() {
        controller.abort();
      },
    },
  });
  await expect(store.write('Work', input)).rejects.toThrow('unavailable');
  expect((await store.hosted!.exportPage('Work')).entries).toEqual([]);
});
