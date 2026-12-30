import contributions from '../../../generated/migrations';
const [migration] = contributions;
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { GlobalSettingsPerson } from '@agimon-ai/po-config/config';
import { describe, expect, it } from 'vitest';

import { createPersonProfile } from '../../../src/services/personProfile';
import { fixture } from './profileMemoryTestSupport';

const alice = { issuer: 'issuer-a', subject: 'same' };
const otherIssuer = { issuer: 'issuer-b', subject: 'same' };
const fields = { name: 'Alice', role: 'Engineer', objective: 'Build', aboutMe: 'Hello' };

describe('personProfile', () => {
  it('keeps the local and named owner together, separates issuers, resolves collisions and survives reopen and later claims', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'person-profile-'));
    const file = path.join(directory, 'memory.sqlite');
    try {
      const { store, db } = await fixture(file);
      let owner: typeof alice | undefined = alice;
      const service = createPersonProfile({ store, digest: async () => 'a'.repeat(64) });
      service.setOwner(() => owner);
      const local = await service.read();
      expect(await service.read(alice)).toEqual(local);
      const other = await service.read(otherIssuer);
      expect(local.id).toBe('u-aaaaaaaaaaaa');
      expect(other.id).toBe('u-aaaaaaaaaaaaa');
      const third = await service.read({ issuer: 'issuer-a', subject: 'different' });
      expect(third.id).not.toBe(other.id);
      const buckets = await db.all<{ bucket: string }>(
        `SELECT bucket FROM ${migration.prefix}_people WHERE bucket != ?`,
        'owner',
      );
      expect(buckets).toHaveLength(2);
      for (const row of buckets) expect(row.bucket).toMatch(/^[a-f0-9]{64}$/);
      await service.update(undefined, { ...fields, expectedRevision: 1 });
      await store.close();

      const reopened = await fixture(file);
      const restored = createPersonProfile({ store: reopened.store });
      restored.setOwner(() => owner);
      expect(await restored.read(alice)).toMatchObject({ id: local.id, name: 'Alice', revision: 2 });
      owner = undefined;
      expect((await restored.read(otherIssuer)).id).toBe(other.id);
      owner = otherIssuer;
      expect((await restored.read(otherIssuer)).id).toBe(local.id);
      expect((await restored.read()).id).toBe(local.id);
      expect((await restored.read(alice)).id).not.toBe(local.id);
      await reopened.store.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('checks revisions and field bounds without replacing the existing profile', async () => {
    const { store } = await fixture();
    const service = createPersonProfile({ store });
    const first = await service.read(alice);
    const updated = await service.update(alice, { ...fields, expectedRevision: first.revision });
    expect(updated.revision).toBe(2);
    await expect(service.update(alice, { ...fields, expectedRevision: 1 })).rejects.toThrow('changed');
    await expect(service.update(alice, { ...fields, name: 'x'.repeat(81), expectedRevision: 2 })).rejects.toThrow(
      'name',
    );
    expect(await service.read(alice)).toEqual(updated);
    await store.close();
  });

  it('patches only supplied fields in the resolved bucket after an owner claim', async () => {
    const { store } = await fixture();
    const service = createPersonProfile({ store });
    await service.update(undefined, {
      ...fields,
      name: 'Local owner',
      avatar: 'data:image/png;base64,owner',
      expectedRevision: 1,
    });
    const member = await service.update(alice, {
      ...fields,
      name: 'Member',
      avatar: 'data:image/png;base64,member',
      expectedRevision: 1,
    });
    // Claim changes the destination after an earlier API read. Only the supplied patch crosses the boundary.
    service.setOwner(() => alice);
    const patched = await service.update(alice, {
      avatar: 'data:image/png;base64,new',
      expectedRevision: member.revision,
    });
    expect(patched).toMatchObject({
      name: 'Local owner',
      role: fields.role,
      avatar: 'data:image/png;base64,new',
      revision: 3,
    });
    const textOnly = await service.update(alice, { name: '', expectedRevision: 3 });
    expect(textOnly).toMatchObject({ name: '', role: fields.role, avatar: patched.avatar, revision: 4 });
    const cleared = await service.update(alice, { avatar: null, expectedRevision: 4 });
    expect(cleared.avatar).toBeUndefined();
    expect(cleared.name).toBe('');
    await expect(service.update(alice, { avatar: null, expectedRevision: 4 })).rejects.toThrow('changed');
    await store.close();
  });

  it('captures one bucket per update and reads the owner binding on every operation', async () => {
    const { store } = await fixture();
    let owner = alice;
    const service = createPersonProfile({
      store,
      digest: async () => {
        owner = otherIssuer;
        return 'b'.repeat(64);
      },
    });
    const release = service.setOwner(() => owner);
    await service.update(alice, { ...fields, expectedRevision: 1 });
    expect(await service.read()).toMatchObject({ name: 'Alice' });
    expect(await service.read(alice)).toMatchObject({ name: '' });
    release();
    expect(await service.read(otherIssuer)).toMatchObject({ name: '' });
    await store.close();
  });

  it('takes text from Global settings, keeps the host avatar, and refuses text edits while Global applies', async () => {
    const { store } = await fixture();
    let people: GlobalSettingsPerson[] = [
      { binding: { ...alice, org: 'org' }, person: { name: 'Global Alice', role: 'x'.repeat(200), extra: 'ignored' } },
      { binding: { ...otherIssuer, org: 'org' }, person: { name: 'Teammate' } },
    ];
    const service = createPersonProfile({ store, globalPeople: async () => people });
    // Signed out, the local owner has no Global profile.
    expect(await service.read()).not.toHaveProperty('source');
    service.setOwner(() => alice);
    const host = await service.update(undefined, { avatar: 'data:image/png;base64,host', expectedRevision: 1 });
    expect(host).toMatchObject({ source: 'global', name: 'Global Alice', objective: '', aboutMe: '' });
    expect(host.role).toHaveLength(120);
    expect(host).not.toHaveProperty('extra');
    expect(host.avatar).toBe('data:image/png;base64,host');
    await expect(service.update(alice, { name: 'Edited', expectedRevision: 2 })).rejects.toThrow('Global settings');
    // A teammate's Global profile reaches session lookups by id, without exposing the bucket.
    const teammate = await service.read(otherIssuer);
    const found = await service.findById(teammate.id);
    expect(found).toMatchObject({ name: 'Teammate', source: 'global' });
    expect(found).not.toHaveProperty('bucket');
    // Without a Global section the host profile is the fallback, and editable again.
    people = [];
    expect(await service.read(alice)).toMatchObject({ name: '', avatar: host.avatar });
    expect(await service.update(alice, { name: 'Host Alice', expectedRevision: 2 })).toMatchObject({
      name: 'Host Alice',
    });
    await store.close();
  });
});
