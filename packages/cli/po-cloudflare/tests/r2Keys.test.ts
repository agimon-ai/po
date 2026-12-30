import { expect, it } from 'vitest';

import {
  hostedSessionKeys,
  mountedKey,
  orgSpaceManifest,
  purgePrefixesFor,
  r2Id,
  r2WriteMetadata,
  workspaceBlobKey,
} from '../src/composition/r2Keys';

it('isolates identical session IDs across organizations and workspaces', () => {
  const first = hostedSessionKeys('one', 'a', 's');
  const second = hostedSessionKeys('one', 'b', 's');
  const other = hostedSessionKeys('two', 'a', 's');
  expect(first.attachment('id', 'test.pdf')).toBe('v2/orgs/one/workspaces/a/sessions/s/attachments/id/test.pdf');
  expect(() => first.attachment('id', '../file')).toThrow();
  expect(() => first.attachment('other/id', 'file')).toThrow();
  expect(first.workflowAssets).toBe('v2/orgs/one/workspaces/a/sessions/s/workflow-assets/');
  expect(first.shelf).toBe(second.shelf);
  expect(first.shelf).not.toBe(other.shelf);
  expect(new Set([first, second, other].flatMap(({ artifacts, logs }) => [artifacts, logs])).size).toBe(6);
});

it('rejects invalid identifiers even at untyped RPC boundaries', () => {
  for (const id of ['', 'a/b', '..', 'a'.repeat(129), null, undefined, 12]) expect(() => r2Id(id as string)).toThrow();
});

it('keeps Unicode names without accepting mount aliases', () => {
  const key = (target: string) => mountedKey('/files', 'prefix/', target);
  expect(key('/files/🌱/á')).toBe('prefix/🌱/á');
  for (const target of ['/files2/a', '/files/../a', '/files//a', '/files/a\\b', '/files/\uD800'])
    expect(() => key(target)).toThrow();
});

it('derives write identity from the mount, not tenant-like file names', async () => {
  const bytes = new Uint8Array();
  const keys = hostedSessionKeys('org', 'workspace', 'session');
  const metadata = await r2WriteMetadata(keys.artifacts + 'members/x/incarnations/4', bytes);
  expect(metadata).toMatchObject({
    orgId: 'org',
    workspaceId: 'workspace',
    sessionId: 'session',
    ledgerScope: 'session',
    sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  });
  expect(metadata).not.toHaveProperty('memberId');
  expect(await r2WriteMetadata('orgs/org/shelf/name', bytes)).toBeUndefined();
  expect(await r2WriteMetadata('v2/orgs/org/members/u/incarnations/4/profiles/file', bytes)).toMatchObject({
    memberId: 'u',
    incarnation: '4',
    ledgerScope: 'member',
  });
});

it('keeps org manifests outside the shared file namespace', async () => {
  const key = orgSpaceManifest('one', 'design');
  expect(key).toBe('v2/orgs/one/shared/spaces-meta/design/manifest.json');
  expect(key.startsWith(hostedSessionKeys('one', 'a', 's').shelf)).toBe(false);
  expect(await r2WriteMetadata(key, new Uint8Array())).toMatchObject({ orgId: 'one', ledgerScope: 'org' });
  expect(() => orgSpaceManifest('one', '../two')).toThrow();
  expect(() => orgSpaceManifest('one/two', 'design')).toThrow();
});

it('scopes UUID blobs to the workspace rather than the session', async () => {
  const id = crypto.randomUUID();
  const key = workspaceBlobKey('org', 'ws', id);
  expect(key).toBe(`v2/orgs/org/workspaces/ws/blobs/${id}`);
  expect(await r2WriteMetadata(key, new Uint8Array())).toMatchObject({ workspaceId: 'ws', ledgerScope: 'workspace' });
  expect(() => workspaceBlobKey('org', 'ws', 'not-a-uuid')).toThrow();
});

const artifact = (prefix: string) => ({ bucket: 'PO_ARTIFACTS', prefix });
const registry = (prefix: string) => ({ bucket: 'PO_REGISTRIES', prefix });

it('limits hosted org and account purges to their own roots and registry collections', () => {
  expect(purgePrefixesFor('v2', 'hosted', 'org', { orgId: 'o' })).toEqual([
    artifact('v2/orgs/o/'),
    registry('v2/orgs/o/plugins/'),
    registry('v2/orgs/o/members/'),
  ]);
  expect(purgePrefixesFor('v2', 'hosted', 'account', { personKey: 'p' })).toEqual([artifact('v2/accounts/p/')]);
});

it('isolates a retired incarnation from earlier or rejoined members in both buckets', () => {
  const prefix = 'v2/orgs/o/members/m/incarnations/1/';
  expect(purgePrefixesFor('v2', 'hosted', 'member', { orgId: 'o', memberId: 'm', incarnation: 1 })).toEqual([
    artifact(prefix),
    registry(prefix),
  ]);
  for (const incarnation of [undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
    expect(() => purgePrefixesFor('v2', 'hosted', 'member', { orgId: 'o', memberId: 'm', incarnation })).toThrow();
});

it('keeps hosted session purges below workspace blob storage', () => {
  const target = { orgId: 'o', workspaceId: 'w', sessionId: 's' };
  expect(purgePrefixesFor('v2', 'hosted', 'workspace', target)).toEqual([artifact('v2/orgs/o/workspaces/w/')]);
  expect(purgePrefixesFor('v2', 'hosted', 'session', target)).toEqual([artifact('v2/orgs/o/workspaces/w/sessions/s/')]);
});

it('keeps public org and verified account roots separate', () => {
  expect(purgePrefixesFor('v1', 'signed-in', 'org', { orgId: 'o' })).toEqual([
    artifact('orgs/o/'),
    artifact('runner-logs/orgs/o/'),
    artifact('scaffolds/orgs/o/'),
  ]);
  expect(purgePrefixesFor('v1', 'signed-in', 'account', { personKey: 'p' })).toEqual([
    artifact('space/users/p/'),
    artifact('space/users/.meta/p/'),
    artifact('scaffolds/people/p/'),
  ]);
  expect(purgePrefixesFor('v1', 'bearer', 'org', { ownerDoId: 'd' })).toEqual([
    artifact('d/shelf/'),
    artifact('d/sessions/'),
    artifact('runner-logs/d/'),
    artifact('scaffolds/'),
    artifact('space/'),
  ]);
});

it('drains v1 sessions individually without widening workspace cleanup', () => {
  const target = { orgId: 'o', ownerDoId: 'd', workspaceId: 'w', sessionId: 's' };
  expect(purgePrefixesFor('v1', 'signed-in', 'workspace', target)).toEqual([]);
  expect(purgePrefixesFor('v1', 'signed-in', 'session', target)).toEqual([
    artifact('orgs/o/sessions/s/'),
    artifact('runner-logs/orgs/o/s/'),
  ]);
  expect(purgePrefixesFor('v1', 'bearer', 'session', target)).toEqual([
    artifact('d/sessions/s/'),
    artifact('runner-logs/d/s/'),
  ]);
});

it('rejects mismatched storage modes, missing targets and path injection', () => {
  expect(() => purgePrefixesFor('v1', 'hosted', 'org', { orgId: 'o' })).toThrow();
  expect(() => purgePrefixesFor('v2', 'bearer', 'org', { ownerDoId: 'd' })).toThrow();
  expect(() => purgePrefixesFor('v1', 'bearer', 'account', { personKey: 'p' })).toThrow();
  expect(() => purgePrefixesFor('v2', 'hosted', 'session', { orgId: 'o', sessionId: 's' })).toThrow();
  expect(() => purgePrefixesFor('v1', 'signed-in', 'org', { orgId: 'o/../x' })).toThrow();
  expect(() => purgePrefixesFor('v2', 'hosted', 'other' as 'org', { orgId: 'o' })).toThrow();
});
