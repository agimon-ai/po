import { describe, expect, it } from 'vitest';

import {
  accountStore,
  resolveAccountRows,
  type AccountAuthority,
  type AccountMount,
} from '../src/composition/accountRows';
import { artifactPath } from '../src/composition/artifactPath';
import { cloudRoute } from '../src/composition/cloudRouting';
import type { WorkspaceRows } from '../src/composition/computerFileStore';
import { DO_HOME } from '../src/composition/doFileSystem';
import {
  ownerScaffoldRoutes,
  scaffoldTenancy,
  sessionScaffoldRoutes,
  withAccountScaffolds,
} from '../src/composition/scaffolds';
import {
  ownerSpaceRoutes,
  sessionSpaceRoutes,
  sharedSpaceProvider,
  spaceLockAccount,
  shelfWhile,
} from '../src/composition/space';
import type { TransferOp } from '../src/composition/transferOps';

const issuer = 'https://po.test';
const signal = new AbortController().signal;
const caller = (subject: string, org: string, from = issuer) => ({ principal: { issuer: from, subject }, org });

describe('sharedSpaceProvider', () => {
  it('asks about membership on every resolution, so a removed starter loses Shared at once', async () => {
    const members = new Set(['ada']);
    const shared = sharedSpaceProvider({ issuer, org: 'acme', isMember: async (subject) => members.has(subject) });
    expect(await shared.resolve(caller('ada', 'acme'), signal)).toEqual({
      root: expect.stringMatching(/po-space\/orgs\/acme\/shelf$/),
      capabilities: {
        deleteFiles: false,
        deleteSpace: false,
        moveIn: true,
        moveOut: false,
        renameSpace: false,
        writeFiles: false,
      },
    });
    members.delete('ada');
    expect(await shared.resolve(caller('ada', 'acme'), signal)).toBeUndefined();
  });

  it('refuses another issuer, another org, a malformed org and a caller without a principal', async () => {
    const shared = sharedSpaceProvider({ issuer, org: 'acme', isMember: async () => true });
    expect(await shared.resolve(caller('ada', 'acme', 'https://evil.test'), signal)).toBeUndefined();
    expect(await shared.resolve(caller('ada', 'acme', 'not a url'), signal)).toBeUndefined();
    expect(await shared.resolve(caller('ada', 'other'), signal)).toBeUndefined();
    expect(await shared.resolve(caller('ada', '../acme'), signal)).toBeUndefined();
    expect(await shared.resolve({ org: 'acme' }, signal)).toBeUndefined();
    // The same issuer written with a trailing slash still matches.
    expect(await shared.resolve(caller('ada', 'acme', `${issuer}/`), signal)).toBeDefined();
  });

  it("gives the owner object's admitted caller their own org's shelf", async () => {
    const shared = sharedSpaceProvider({ issuer });
    expect(await shared.resolve(caller('ada', 'beta'), signal)).toMatchObject({
      root: expect.stringMatching(/po-space\/orgs\/beta\/shelf$/),
    });
  });
});

describe('shelfWhile', () => {
  it('closes every file operation on the org shelf once the check fails, and leaves other routes alone', async () => {
    const calls: string[] = [];
    const rows = (name: string): WorkspaceRows => ({
      transfer: {
        authority: name,
        pin: async () => null,
        openPinned: async () => new ReadableStream<Uint8Array>(),
        publishExclusive: async () => false,
        probe: async () => null,
        deletePinned: async () => {},
      },
      maxFileBytes: () => 1,
      get: async () => (calls.push(`${name}.get`), undefined),
      children: async () => (calls.push(`${name}.children`), []),
      load: async () => (calls.push(`${name}.load`), new Uint8Array()),
      put: async () => void calls.push(`${name}.put`),
      delete: async () => void calls.push(`${name}.delete`),
      move: async () => void calls.push(`${name}.move`),
    });
    let open = true;
    const [shelf, personal] = shelfWhile(
      [
        { root: '/shelf', rows: rows('shelf') },
        { root: '/personal', rows: rows('personal') },
      ],
      '/shelf',
      async () => open,
    );
    await shelf!.rows.children('/shelf');
    expect(calls).toEqual(['shelf.children']);

    const transfer = shelf!.rows.transfer!;
    expect(transfer.authority).toBe('shelf');
    expect(await transfer.pin('/shelf/a')).toBeNull();
    open = false;
    const row = { path: '/shelf/a' } as never;
    for (const run of [
      () => transfer.pin('/shelf/a'),
      () => transfer.openPinned(row),
      () => transfer.publishExclusive(row, new ReadableStream()),
      () => transfer.probe(row),
      () => transfer.deletePinned(row),
      () => shelf!.rows.get('/shelf/a'),
      () => shelf!.rows.children('/shelf'),
      () => shelf!.rows.load(row),
      () => shelf!.rows.put('/shelf/a', 'file', new Uint8Array()),
      () => shelf!.rows.delete('/shelf/a'),
      () => shelf!.rows.move('/shelf/a', '/shelf/b'),
    ])
      await expect(run()).rejects.toThrow('open only to members');
    expect(calls).toEqual(['shelf.children']);
    await personal!.rows.children('/personal');
    expect(calls).toEqual(['shelf.children', 'personal.children']);
  });
});

it('does not route Space template creation on Cloud', () => {
  const token = `e30.${btoa(JSON.stringify({ org: 'org' }))}.signature`;
  const request = (path: string, method: string) =>
    new Request(`https://cloud.example/api/plugins/space${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
    });
  expect(cloudRoute(request('/spaces', 'GET'))).toBeDefined();
  expect(cloudRoute(request('/from-template', 'POST'))).toBeUndefined();
});

describe('storage tenancy', () => {
  const starter = { issuer, subject: 'ada', org: 'acme' };
  const bucket = {} as Parameters<typeof accountStore>[0];
  const storage = { layout: 'v2', issuer } as const;
  it('requires verified issuer spelling, preserves both historical v1 roots and never falls back on v2', async () => {
    const legacyStorage = { layout: 'v1', issuer: issuer + '/' } as const;
    expect(await sessionSpaceRoutes(bucket, starter, legacyStorage)).toEqual([]);
    const legacy = await sessionSpaceRoutes(bucket, starter, {
      ...legacyStorage,
      legacyAuthority: () => ({}) as AccountAuthority,
    });
    expect(new Set(legacy.map((route) => route.root)).size).toBe(4);
    expect(await sessionSpaceRoutes(bucket, starter, storage)).toEqual([]);
    const forged = { ...starter, issuer: issuer + '/other' };
    await expect(sessionSpaceRoutes(bucket, forged, storage)).rejects.toThrow('issuer');
    await expect(sessionScaffoldRoutes(bucket, forged, 'acme', async () => true, storage)).rejects.toThrow('issuer');
    expect(
      await sharedSpaceProvider({ ...storage }).resolve(caller('ada', 'acme', forged.issuer), signal),
    ).toBeUndefined();
  });
  it('resolves personal, metadata and scaffold rows per account and rechecks shared membership', async () => {
    const seen: AccountMount[] = [];
    const authority = {
      accountGet: async (mount: AccountMount) => {
        seen.push(mount);
      },
    } as unknown as AccountAuthority;
    const routes = await sessionSpaceRoutes(bucket, starter, { ...storage, authority });
    const scaffolds = await sessionScaffoldRoutes(bucket, starter, 'acme', async () => false, {
      ...storage,
      authority,
    });
    for (const route of [...routes, scaffolds[0]!]) await route.rows.get(route.root + '/file');
    expect(seen.map((m) => m.area)).toEqual(['personal', 'meta', 'scaffolds']);
    expect(new Set(seen.map((m) => m.personKey)).size).toBe(1);
    await expect(scaffolds[1]!.rows.children(scaffolds[1]!.root)).rejects.toThrow('members');
    const selected: string[] = [];
    const owner = ownerSpaceRoutes(bucket, {
      layout: 'v2',
      org: 'acme',
      authority: (key) => {
        selected.push(key);
        return authority;
      },
    });
    for (const route of routes) {
      const mount = owner.find((m) => route.root.startsWith(m.root + '/'))!;
      await mount.rows.get(route.root + '/file');
    }
    expect(selected).toEqual([seen[0]!.personKey, seen[0]!.personKey]);
    expect(seen.slice(3)).toEqual(seen.slice(0, 2));
  });
  it('routes both v1 issuer spellings through the same account mounts from owners and sessions', async () => {
    const writes: AccountMount[] = [];
    const authority = (key: string) =>
      ({
        accountPut: async (mount: AccountMount) => {
          expect(mount.personKey).toBe(key);
          writes.push(mount);
          return true;
        },
      }) as unknown as AccountAuthority;
    const owner = { layout: 'v1', authority } as const;
    const session = { layout: 'v1', issuer: issuer + '/', legacyAuthority: authority } as const;
    const mounts = [...ownerSpaceRoutes(bucket, owner), ...ownerScaffoldRoutes(bucket, owner)];
    const routes = [
      ...(await sessionSpaceRoutes(bucket, starter, session)),
      ...(await sessionScaffoldRoutes(bucket, starter, undefined, async () => false, session)),
    ];
    for (const route of routes) {
      const target = route.root + '/file';
      const mount = mounts.find((m) => target.startsWith(m.root + '/'))!;
      await route.rows.put(target, 'file', new Uint8Array());
      await mount.rows.put(target, 'file', new Uint8Array());
      expect(writes.at(-1)).toEqual(writes.at(-2));
    }
    expect(writes).toHaveLength(12);
    expect(new Set(writes.map((m) => m.personKey)).size).toBe(2);
  });
  it.each(['v1', 'v2'] as const)('delegates %s org writes without changing the physical prefixes', async (layout) => {
    const owner = {
      layout,
      org: 'acme',
      authority: () => {
        throw new Error('unexpected account');
      },
    };
    const keys: string[] = [];
    const mutations = {
      hidden: () => false,
      put: async (key: string) => {
        keys.push(key);
        return { key, size: 0, etag: 'e', version: '1', uploaded: new Date(), customMetadata: {} };
      },
      delete: async () => {},
    };
    const shelf = ownerSpaceRoutes(bucket, owner, undefined, mutations).at(-1)!;
    const org = ownerScaffoldRoutes(bucket, owner, undefined, mutations)[0]!;
    const [session] = await sessionScaffoldRoutes(
      bucket,
      starter,
      'acme',
      async () => true,
      { layout, issuer },
      undefined,
      mutations,
    );
    for (const route of [shelf, org, session!]) await route.rows.put(route.root + '/a', 'file', new Uint8Array());
    const prefix = layout === 'v2' ? 'v2/orgs/acme/shared/' : 'orgs/acme/';
    const scaffold = layout === 'v2' ? prefix + 'scaffolds/a' : 'scaffolds/orgs/acme/a';
    expect(keys).toEqual([prefix + 'shelf/a', scaffold, scaffold]);
  });
  it('uses the v2 artifact shelf for the pinned org without a wide org mount', async () => {
    const keys: string[] = [];
    const artifacts = {
      head: async (key: string) => {
        keys.push(key);
        return { size: 1, uploaded: new Date() };
      },
    } as unknown as Parameters<typeof accountStore>[0];
    const routes = ownerSpaceRoutes(artifacts, {
      layout: 'v2',
      org: 'acme',
      authority: () => {
        throw new Error('unexpected account');
      },
    });
    const shelf = routes.find((route) => route.root.endsWith('/acme/shelf'))!;
    await shelf.rows.get(shelf.root + '/a');
    expect(keys).toEqual(['v2/orgs/acme/shared/shelf/a']);
    expect(routes.some((route) => route.root.endsWith('/orgs'))).toBe(false);
  });
  it('sends personal leases to the same account across orgs and refuses a missing authority', async () => {
    const tenancy = scaffoldTenancy(undefined, storage);
    const identity = await tenancy.identity!(starter, signal);
    expect(identity).toMatchObject({ accountScoped: true });
    expect(await tenancy.identity!({ ...starter, org: 'beta' }, signal)).toEqual(identity);
    const key = identity!.profileId!;
    const lease = { domainKey: 'account:' + key, keys: ['source:personal:test'], staleMs: 100 };
    const authority = {
      accountScaffoldAcquireLease: async (person: string) => ({ leaseToken: person, generation: 1 }),
    } as unknown as AccountAuthority;
    const routed = withAccountScaffolds({} as Parameters<typeof withAccountScaffolds>[0], (person) =>
      person === key ? authority : undefined,
    );
    expect(await routed.acquireLease(lease, signal)).toMatchObject({ leaseToken: key });
    await expect(routed.acquireLease({ ...lease, domainKey: 'account:' + '0'.repeat(64) }, signal)).rejects.toThrow(
      'unavailable',
    );
  });
  it('returns empty folders and identity without a person on v2 instead of falling back to host:owner', async () => {
    const v2 = scaffoldTenancy(undefined, storage);
    expect(await v2.folders(undefined, signal)).toEqual({});
    expect(await v2.identity!(undefined, signal)).toEqual({});
    const v1 = scaffoldTenancy(undefined, { layout: 'v1', issuer });
    expect(await v1.folders(undefined, signal)).toBeUndefined();
    expect(await v1.identity!(undefined, signal)).toEqual({ orgId: 'owner' });
  });
});

it('routes personal, manifest and custom locks to one account but never shared shelf locks', async () => {
  const { spaceUsersRoot } = await import('@agimon-ai/po-space');
  const users = spaceUsersRoot(artifactPath, {}, DO_HOME);
  const key = 'a'.repeat(64);
  expect(spaceLockAccount(users + '/' + key)).toBe(key);
  expect(spaceLockAccount(users + '/.meta/' + key)).toBe(key);
  expect(spaceLockAccount(users + '/.meta/' + key + '/custom/id')).toBe(key);
  expect(spaceLockAccount(users + '/' + key + '1')).toBeUndefined();
  expect(spaceLockAccount('r2:PO_ARTIFACTS:v2/orgs/' + key + '/shared/shelf/')).toBeUndefined();
});

it('checks transfer authorities across RPC and resolves virtual meta keys', async () => {
  const personKey = 'a'.repeat(64);
  const keys: string[] = [];
  const bucket = {
    list: async () => ({ objects: [], truncated: false }),
    head: async (key: string) => {
      keys.push(key);
      return null;
    },
  } as unknown as Parameters<typeof accountStore>[0];
  const server = (mount: AccountMount) => accountStore(bucket, 'v2', mount).transfer!;
  const rpc = {
    accountPin: (mount: AccountMount, key: string) => server(mount).pin(key),
    accountProbe: (mount: AccountMount, op: TransferOp) => server(mount).probe(op),
  } as AccountAuthority;
  const root = '/meta/' + personKey;
  const client = resolveAccountRows(rpc, personKey, 'meta', root).transfer!;
  const op = { dstAuthority: client.authority, dstKey: root + '/trash/id/file' } as TransferOp;
  expect(await client.pin(root + '/manifest')).toBeNull();
  expect(await client.probe(op)).toBeNull();
  await expect(client.pin(root + '/../outside')).rejects.toThrow();
  await expect(client.deletePinned({ ...op, srcKey: root + '/manifest', srcAuthority: 'wrong' })).rejects.toThrow(
    'authority',
  );
  await expect(server({ personKey, root, area: 'personal' }).probe(op)).rejects.toThrow('authority');
  expect(keys).toEqual([
    'v2/accounts/' + personKey + '/spaces/meta/manifest',
    'v2/accounts/' + personKey + '/spaces/trash/id/file',
  ]);
});
