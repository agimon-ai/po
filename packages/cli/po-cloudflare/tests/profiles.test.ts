import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it, vi } from 'vitest';

import {
  guardMemberProfiles,
  memberProfilePrompt,
  profileTenancy,
  retireMemberHome,
} from '../src/composition/profiles';
import { StoragePurge } from '../src/composition/storagePurge';
import { fileFixture } from './support/fileFixture';

it('tracks physical profile writes in both purges and refuses stale incarnation dispatch', async () => {
  const { storage } = fileFixture();
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  const put = vi.fn(async () => {
    await wait;
    return {};
  });
  const raw = { put, delete: vi.fn() } as unknown as Parameters<StoragePurge['guard']>[1];
  const org = new StoragePurge(storage, 'org:team');
  let retired = 0;
  const bucket = guardMemberProfiles(
    storage,
    'team',
    org.guard('PO_ARTIFACTS', raw),
    (id, n) => id === 'ada' && n <= retired,
  );
  const key = 'v2/orgs/team/members/ada/incarnations/1/profiles/file';
  const write = bucket.put(key, 'data');
  const tenant = JSON.stringify(['member', 'team', 'ada', 1]);
  const active = () => storage.sql.exec('SELECT tenant FROM active_physical_ops ORDER BY tenant').toArray();
  expect(active()).toEqual([{ tenant }, { tenant: 'org:team' }]);
  retired = 1;
  await expect(bucket.delete(key)).rejects.toThrow('Storage purged');
  expect(raw.delete).not.toHaveBeenCalled();
  new StoragePurge(storage, tenant).begin();
  release();
  await write;
  expect(active()).toEqual([]);
  await expect(bucket.put(key, 'late')).rejects.toThrow('Storage purged');
  const next = key.replace('/1/', '/2/');
  await bucket.put(next, 'new');
  org.begin();
  await expect(bucket.put(next, 'late')).rejects.toThrow('Storage purged');
  expect(put).toHaveBeenCalledTimes(2);
});

const issuer = 'https://po.test';
const signal = new AbortController().signal;
const person = (subject: string, org: string | undefined, from = issuer) => ({ issuer: from, subject, org });

describe('profileTenancy', () => {
  it('checks shared membership without resolving a private home', async () => {
    const key = vi.fn(async () => 'private');
    const role = vi.fn(async () => 'guest').mockResolvedValueOnce('member');
    const tenancy = profileTenancy(issuer, role, key);
    const actor = person('ada', 'team');
    expect(await tenancy.orgHome!(actor, signal)).toMatch(/profile-orgs\/team$/);
    expect(await tenancy.orgHome!(actor, signal)).toBeUndefined();
    expect(key).not.toHaveBeenCalled();
  });

  it('requires the canonical issuer and matching live membership for hosted private roots', async () => {
    const key = vi.fn(async () => 'v2.ada.1');
    const tenancy = profileTenancy(issuer + '/auth', async () => 'member', key, 'v2');
    const actor = { ...person('ada', 'team'), incarnation: 1 };
    for (const from of [issuer + '/auth', issuer + '/other', 'https://evil.test'])
      expect(await tenancy.folders({ ...actor, issuer: from }, signal)).toBeUndefined();
    expect(key).not.toHaveBeenCalled();
    for (const change of [{ incarnation: undefined }, { incarnation: 2 }, { subject: 'bob' }])
      expect(await tenancy.folders({ ...actor, ...change }, signal)).toBeUndefined();
    for (const invalid of ['legacy', 'v2.ada.01', 'v2.ada.0', 'v2.ada.9007199254740992', 'v2.../ada.1']) {
      key.mockResolvedValueOnce(invalid);
      expect(await tenancy.folders(actor, signal)).toBeUndefined();
      expect(() => retireMemberHome({} as Parameters<typeof retireMemberHome>[0], 'team', invalid, 'v2')).toThrow(
        'Invalid member home',
      );
    }
  });

  it('partitions private homes and removes only retired files, credentials and vault records', async () => {
    const db = new DatabaseSync(':memory:');
    const sql = {
      exec(query: string, ...args: string[]) {
        const rows = db.prepare(query).all(...args);
        return { toArray: () => rows };
      },
    } as unknown as Parameters<typeof retireMemberHome>[0];
    db.exec(
      'CREATE TABLE po_fs_entries(path TEXT); CREATE TABLE profile_credentials(org TEXT, member TEXT); CREATE TABLE member_vault_entries(member TEXT); CREATE TABLE vault_leases(address TEXT); CREATE TABLE vault_deleted(address TEXT)',
    );
    for (const key of ['v2.ada.1', 'v2.ada.10', 'v2.bob.1']) {
      const tenancy = profileTenancy(
        issuer,
        async () => 'member',
        async () => key,
        'v2',
      );
      const [, subject, incarnation] = key.split('.');
      const home = (await tenancy.folders({ ...person(subject!, 'team'), incarnation: Number(incarnation) }, signal))!
        .member;
      expect(home).toBe('/home/po/.po/v2/orgs/team/members/' + subject + '/incarnations/' + incarnation + '/profiles');
      sql.exec('INSERT INTO po_fs_entries(path) VALUES (?)', home + '/profile');
      const member = 'team:' + key;
      sql.exec('INSERT INTO profile_credentials(org,member) VALUES (?,?)', 'team', member);
      sql.exec('INSERT INTO member_vault_entries(member) VALUES (?)', member);
      for (const table of ['vault_leases', 'vault_deleted'])
        sql.exec('INSERT INTO ' + table + '(address) VALUES (?)', JSON.stringify(['owner', member, 'service', 'key']));
    }
    retireMemberHome(sql, 'team', 'v2.ada.1', 'v2');
    expect(sql.exec('SELECT path FROM po_fs_entries ORDER BY path').toArray()).toEqual([
      { path: '/home/po/.po/v2/orgs/team/members/ada/incarnations/10/profiles/profile' },
      { path: '/home/po/.po/v2/orgs/team/members/bob/incarnations/1/profiles/profile' },
    ]);
    for (const table of ['profile_credentials', 'member_vault_entries', 'vault_leases', 'vault_deleted']) {
      const rows = sql.exec('SELECT * FROM ' + table).toArray();
      expect(rows).toHaveLength(2);
      expect(JSON.stringify(rows)).toContain('v2.ada.10');
      expect(JSON.stringify(rows)).toContain('v2.bob.1');
    }
    db.close();
  });

  it('asks the role on every call: owners edit the org, members read it, a removed member gets nothing', async () => {
    const roles = new Map<string, string>([
      ['ada', 'owner'],
      ['bob', 'member'],
    ]);
    const tenancy = profileTenancy(issuer, async (subject) => roles.get(subject));
    const ada = await tenancy.folders(person('ada', 'acme'), signal);
    const bob = await tenancy.folders(person('bob', 'acme'), signal);
    expect(ada?.org).toEqual({ home: expect.stringMatching(/profile-orgs\/acme$/), editable: true });
    expect(bob?.org).toEqual({ home: ada?.org?.home, editable: false });
    // Each member's private folder is their own, inside the org.
    expect(ada?.member).toMatch(/profile-people\/acme\/[^/]+$/);
    expect(bob?.member).not.toBe(ada?.member);
    roles.delete('bob');
    expect(await tenancy.folders(person('bob', 'acme'), signal)).toBeUndefined();
    roles.set('ada', 'admin,member');
    expect((await tenancy.folders(person('ada', 'acme'), signal))?.org?.editable).toBe(true);
  });

  it('refuses another issuer, a malformed or missing org, an unknown role and a failed lookup', async () => {
    const tenancy = profileTenancy(issuer, async () => 'owner');
    expect(await tenancy.folders(person('ada', 'acme', 'https://evil.test'), signal)).toBeUndefined();
    expect(await tenancy.folders(person('ada', '../acme'), signal)).toBeUndefined();
    expect(await tenancy.folders(person('ada', undefined), signal)).toBeUndefined();
    expect(await tenancy.folders(undefined, signal)).toBeUndefined();
    expect(await profileTenancy(issuer, async () => 'guest').folders(person('ada', 'acme'), signal)).toBeUndefined();
    const failing = profileTenancy(issuer, () => Promise.reject(new Error('identity down')));
    expect(await failing.folders(person('ada', 'acme'), signal)).toBeUndefined();
  });

  it('keeps the same person apart across orgs', async () => {
    const tenancy = profileTenancy(issuer, async () => 'member');
    const acme = await tenancy.folders(person('ada', 'acme'), signal);
    const other = await tenancy.folders(person('ada', 'other'), signal);
    expect(other?.member).not.toBe(acme?.member);
    expect(other?.org?.home).not.toBe(acme?.org?.home);
  });
});

describe('memberProfilePrompt', () => {
  const persona = {
    ref: { scope: 'member' as const, id: 'rhea' },
    personaPrompt: 'Private persona',
    identity: { name: 'Rhea' },
  };
  const member = (subject: string) => ({ kind: 'member' as const, issuer, subject });
  const setup = (answer: { persona: typeof persona } | { error: string } = { persona }) => {
    const read = vi.fn(async () => answer);
    const appendCustomEntry = vi.fn(async () => undefined);
    const lane = { id: 1 };
    let fenced = false;
    const prompt = memberProfilePrompt({
      profile: 'rhea',
      starter: 'ada',
      read,
      fenced: () => fenced,
      runtime: () => ({ lane, appendCustomEntry }) as never,
    });
    return { prompt, read, appendCustomEntry, lane, fence: () => (fenced = true) };
  };
  const unavailable = "Profile 'rhea' is not available for this session.";

  it("gives the starter's turn the persona read fresh each dispatch, shown once per lane", async () => {
    const { prompt, read, appendCustomEntry, lane } = setup();
    expect(await prompt([member('ada')], {})).toEqual({ version: 1, content: 'Private persona' });
    await prompt([member('ada')], {});
    expect(read).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledWith({ issuer, subject: 'ada' });
    expect(appendCustomEntry).toHaveBeenCalledOnce();
    lane.id = 2;
    await prompt([member('ada')], {});
    expect(appendCustomEntry).toHaveBeenCalledTimes(2);
  });

  it('refuses any other member, including an admin, before reading, and any refused or mismatched read', async () => {
    const { prompt, read } = setup();
    await expect(prompt([member('ada'), member('bob')], {})).rejects.toThrow(unavailable);
    await expect(prompt([{ kind: 'system' } as never], {})).rejects.toThrow(unavailable);
    expect(read).toHaveBeenCalledTimes(1);
    await expect(setup({ error: 'Private profile admission refused.' }).prompt([member('ada')], {})).rejects.toThrow(
      unavailable,
    );
    const other = { persona: { ...persona, ref: { scope: 'member' as const, id: 'other' } } };
    await expect(setup(other).prompt([member('ada')], {})).rejects.toThrow(unavailable);
  });

  it('refuses once the session is purged or fenced', async () => {
    const { prompt, fence } = setup();
    fence();
    await expect(prompt([member('ada')], {})).rejects.toThrow(unavailable);
  });
});
