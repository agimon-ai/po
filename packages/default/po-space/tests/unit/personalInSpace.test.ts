import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoSpaceCaller, PoSpaceLocation, PoSpaceSessionTarget } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createSpaceService, spacePartitionKey, spacePersonKey } from '../../src/services/space';

const testPath = createNodePlatform().path;

const signal = new AbortController().signal;

const alice: PoSpaceCaller = { principal: { issuer: 'https://id.example', subject: 'alice' }, org: 'org-1' };
const bob: PoSpaceCaller = { principal: { issuer: 'https://id.example', subject: 'bob' }, org: 'org-1' };
const aliceOrg2: PoSpaceCaller = { principal: { issuer: 'https://id.example', subject: 'alice' }, org: 'org-2' };
const aliceNoOrg: PoSpaceCaller = { principal: { issuer: 'https://id.example', subject: 'alice' } };
const anonymous: PoSpaceCaller = {};

function privateSessionFor(caller: PoSpaceCaller, org = caller.org): PoSpaceSessionTarget {
  return {
    sessionId: 'sess-1',
    starter: caller,
    audience: { visibility: 'private', sharedWithOthers: false, ...(org ? { org } : {}) },
  };
}

let home: string;
let personalRoot: string;
let usersRoot: string;
let sharedRoot: string;

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'po-space-partition-'));
  personalRoot = path.join(home, 'personal');
  usersRoot = path.join(home, 'users');
  sharedRoot = path.join(home, 'shared');
  mkdirSync(personalRoot, { recursive: true });
  mkdirSync(usersRoot, { recursive: true });
  mkdirSync(sharedRoot, { recursive: true });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('nested personal-in-space partitions', () => {
  it('stays disabled by default and fails closed without falling back to root Personal Space', async () => {
    const space = createSpaceService({ path: testPath, personal: { root: personalRoot }, usersRoot });
    space.registerProvider({
      id: 'team',
      label: 'Team',
      resolve: async () => ({
        root: sharedRoot,
        incarnation: 'inc-1',
        providerIdentity: 'prov-1',
        supportsPersonalPartition: true,
      }),
    });

    expect(
      await space.resolvePartition!(alice, { kind: 'personal-in-space', parentSpaceId: 'team' }, signal),
    ).toBeUndefined();
    expect(
      await space.checkPartitionSessionEligibility!(
        alice,
        { kind: 'personal-in-space', parentSpaceId: 'team' },
        'notes.md',
        privateSessionFor(alice),
        signal,
      ),
    ).toMatchObject({ eligible: false });
    expect(
      await space.resolvePartitionForSession!(
        alice,
        { kind: 'personal-in-space', parentSpaceId: 'team' },
        'notes.md',
        privateSessionFor(alice),
        signal,
      ),
    ).toBeUndefined();
  });

  it('preserves legacy root Personal Space behavior and refuses personal-in-space inside personal', async () => {
    const fs = createNodePlatform({ homeDirectory: home }).env(home);
    const space = createSpaceService(
      {
        path: testPath,
        personal: { root: personalRoot },
        usersRoot,
        personalPartitions: { enabled: true, hostIdentity: 'host-a' },
      },
      fs,
    );

    const spaces = await space.spaces(anonymous, signal);
    expect(spaces[0]?.id).toBe('personal');
    expect(spaces[0]?.kind).toBe('personal');
    expect(await space.resolve(anonymous, 'personal', signal)).toEqual({ root: personalRoot });
    expect(
      await space.resolvePartition!(alice, { kind: 'personal-in-space', parentSpaceId: 'personal' }, signal),
    ).toBeUndefined();
  });

  it('isolates multiple people inside one Space and one person across multiple Spaces and orgs', async () => {
    const spaceA = path.join(home, 'space-a');
    const spaceB = path.join(home, 'space-b');
    mkdirSync(spaceA, { recursive: true });
    mkdirSync(spaceB, { recursive: true });

    const space = createSpaceService({
      path: testPath,
      personal: { root: personalRoot, coordinatorKey: 'host:local' },
      usersRoot,
      personalPartitions: { enabled: true, hostIdentity: 'host-a', localTenancy: 'tenant-1' },
    });
    space.registerProvider({
      id: 'space-a',
      label: 'Space A',
      resolve: async () => ({
        root: spaceA,
        incarnation: 'inc-a-1',
        providerIdentity: 'prov-1',
        supportsPersonalPartition: true,
      }),
    });
    space.registerProvider({
      id: 'space-b',
      label: 'Space B',
      resolve: async () => ({
        root: spaceB,
        incarnation: 'inc-b-1',
        providerIdentity: 'prov-1',
        supportsPersonalPartition: true,
      }),
    });

    const pAliceA = await space.resolvePartition!(
      alice,
      { kind: 'personal-in-space', parentSpaceId: 'space-a' },
      signal,
    );
    const pBobA = await space.resolvePartition!(bob, { kind: 'personal-in-space', parentSpaceId: 'space-a' }, signal);
    const pAliceB = await space.resolvePartition!(
      alice,
      { kind: 'personal-in-space', parentSpaceId: 'space-b' },
      signal,
    );
    const pAliceOrg2 = await space.resolvePartition!(
      aliceOrg2,
      { kind: 'personal-in-space', parentSpaceId: 'space-a' },
      signal,
    );
    const pAliceNoOrg = await space.resolvePartition!(
      aliceNoOrg,
      { kind: 'personal-in-space', parentSpaceId: 'space-a' },
      signal,
    );

    expect(pAliceA).toBeDefined();
    expect(pBobA).toBeDefined();
    expect(pAliceB).toBeDefined();
    expect(pAliceOrg2).toBeDefined();
    expect(pAliceNoOrg).toBeDefined();

    const ids = new Set([
      pAliceA!.partitionId,
      pBobA!.partitionId,
      pAliceB!.partitionId,
      pAliceOrg2!.partitionId,
      pAliceNoOrg!.partitionId,
    ]);
    expect(ids.size).toBe(5);

    for (const part of [pAliceA!, pBobA!, pAliceB!, pAliceOrg2!, pAliceNoOrg!]) {
      expect(part.root.startsWith(spaceA)).toBe(false);
      expect(part.root.startsWith(spaceB)).toBe(false);
      expect(part.root.startsWith(personalRoot)).toBe(false);
      expect(part.coordinatorKey).toBe(`host:local:partition:${part.partitionId}`);
    }

    // Provider identity also scopes the partition key.
    const key1 = await spacePartitionKey({
      providerIdentity: 'prov-1',
      parentSpaceId: 'space-a',
      parentIncarnation: 'inc-a-1',
      issuer: 'https://id.example',
      subject: 'alice',
      org: 'org-1',
    });
    const key2 = await spacePartitionKey({
      providerIdentity: 'prov-2',
      parentSpaceId: 'space-a',
      parentIncarnation: 'inc-a-1',
      issuer: 'https://id.example',
      subject: 'alice',
      org: 'org-1',
    });
    expect(key1).not.toBe(key2);
    expect(pAliceA!.partitionId).toBe(key1);
  });

  it('physically isolates partition files from parent listings and findSpaceFile', async () => {
    const fs = createNodePlatform({ homeDirectory: home }).env(home);
    const space = createSpaceService(
      {
        path: testPath,
        personal: { root: personalRoot },
        usersRoot,
        personalPartitions: { enabled: true, hostIdentity: 'host-a' },
      },
      fs,
    );
    space.registerProvider({
      id: 'shared',
      label: 'Shared',
      resolve: async () => ({
        root: sharedRoot,
        incarnation: 'inc-1',
        providerIdentity: 'prov-1',
        supportsPersonalPartition: true,
      }),
    });

    writeFileSync(path.join(sharedRoot, 'public.md'), 'shared');
    const partition = await space.resolvePartition!(
      alice,
      { kind: 'personal-in-space', parentSpaceId: 'shared' },
      signal,
    );
    expect(partition).toBeDefined();
    mkdirSync(partition!.root, { recursive: true });
    const secretFile = path.join(partition!.root, 'private.md');
    writeFileSync(secretFile, 'top-secret');

    const listing = await space.list(alice, 'shared', signal);
    expect(listing.items.map((item) => item.path)).toEqual(['public.md']);
    expect(await space.findSpaceFile!(alice, secretFile, signal)).toBeUndefined();
  });

  it('fails closed on missing identity, unsupported provider, missing incarnation, and missing providerIdentity', async () => {
    const space = createSpaceService({
      path: testPath,
      personal: { root: personalRoot },
      usersRoot,
      personalPartitions: { enabled: true, hostIdentity: 'host-a' },
    });
    const cases: Array<[string, PoSpaceLocation]> = [
      ['unsupported', { root: sharedRoot, incarnation: 'inc-1', providerIdentity: 'prov-1' }],
      ['no-incarnation', { root: sharedRoot, providerIdentity: 'prov-1', supportsPersonalPartition: true }],
      ['no-provider-id', { root: sharedRoot, incarnation: 'inc-1', supportsPersonalPartition: true }],
    ];
    for (const [id, location] of cases) {
      space.registerProvider({ id, label: id, resolve: async () => location });
      expect(
        await space.resolvePartition!(alice, { kind: 'personal-in-space', parentSpaceId: id }, signal),
      ).toBeUndefined();
    }
    space.registerProvider({
      id: 'valid',
      label: 'Valid',
      resolve: async () => ({
        root: sharedRoot,
        incarnation: 'inc-1',
        providerIdentity: 'prov-1',
        supportsPersonalPartition: true,
      }),
    });
    expect(
      await space.resolvePartition!(anonymous, { kind: 'personal-in-space', parentSpaceId: 'valid' }, signal),
    ).toBeUndefined();
    expect(
      await space.resolvePartition!(
        { principal: { issuer: '', subject: 'alice' } },
        { kind: 'personal-in-space', parentSpaceId: 'valid' },
        signal,
      ),
    ).toBeUndefined();
  });

  it('denies access after revocation and prevents parent recreation from inheriting old private data', async () => {
    let allowed = true;
    let incarnation = 'inc-1';
    const space = createSpaceService({
      path: testPath,
      personal: { root: personalRoot },
      usersRoot,
      personalPartitions: { enabled: true, hostIdentity: 'host-a' },
    });
    space.registerProvider({
      id: 'project',
      label: 'Project',
      resolve: async () =>
        allowed
          ? {
              root: sharedRoot,
              incarnation,
              providerIdentity: 'prov-1',
              supportsPersonalPartition: true,
            }
          : undefined,
    });

    const first = await space.resolvePartition!(alice, { kind: 'personal-in-space', parentSpaceId: 'project' }, signal);
    expect(first).toBeDefined();
    mkdirSync(first!.root, { recursive: true });
    writeFileSync(path.join(first!.root, 'secret.txt'), 'old-incarnation');

    // Revocation fails closed.
    allowed = false;
    expect(
      await space.resolvePartition!(alice, { kind: 'personal-in-space', parentSpaceId: 'project' }, signal),
    ).toBeUndefined();
    expect(
      await space.checkPartitionSessionEligibility!(
        alice,
        { kind: 'personal-in-space', parentSpaceId: 'project' },
        'secret.txt',
        privateSessionFor(alice),
        signal,
      ),
    ).toMatchObject({ eligible: false });

    // Re-grant with a new incarnation: same parentSpaceId must not inherit old partition.
    allowed = true;
    incarnation = 'inc-2';
    const second = await space.resolvePartition!(
      alice,
      { kind: 'personal-in-space', parentSpaceId: 'project' },
      signal,
    );
    expect(second).toBeDefined();
    expect(second!.partitionId).not.toBe(first!.partitionId);
    expect(second!.root).not.toBe(first!.root);
    expect(readFileSync(path.join(first!.root, 'secret.txt'), 'utf8')).toBe('old-incarnation');
  });

  it('scopes custom spaces with a fresh incarnation and keeps legacy manifests without incarnation usable', async () => {
    const fs = createNodePlatform({ homeDirectory: home }).env(home);
    const space = createSpaceService(
      {
        path: testPath,
        personal: { root: personalRoot },
        usersRoot,
        personalPartitions: { enabled: true, hostIdentity: 'host-a' },
      },
      fs,
    );

    const created = await space.createSpace(alice, 'Research', signal);
    const firstPart = await space.resolvePartition!(
      alice,
      { kind: 'personal-in-space', parentSpaceId: created.id },
      signal,
    );
    expect(firstPart).toBeDefined();

    // Deleting and recreating with the same name yields a new incarnation and partition.
    await space.deleteSpace(alice, created.id, undefined, signal);
    const recreated = await space.createSpace(alice, 'Research', signal);
    const secondPart = await space.resolvePartition!(
      alice,
      { kind: 'personal-in-space', parentSpaceId: recreated.id },
      signal,
    );
    expect(secondPart).toBeDefined();
    expect(secondPart!.partitionId).not.toBe(firstPart!.partitionId);

    // Legacy custom space record without incarnation remains listed/resolved, but fails closed for partitions.
    const metaDir = path.join(usersRoot, '.meta', await spacePersonKey(alice.principal!));
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(
      path.join(metaDir, 'spaces.json'),
      JSON.stringify({ spaces: [{ id: 'legacy', label: 'Legacy', createdAt: 1 }] }),
    );
    expect((await space.spaces(alice, signal)).map((s) => s.id)).toContain('legacy');
    expect(await space.resolve(alice, 'legacy', signal)).toBeDefined();
    expect(
      await space.resolvePartition!(alice, { kind: 'personal-in-space', parentSpaceId: 'legacy' }, signal),
    ).toBeUndefined();
  });

  it('enforces same-person, private-audience, org-match, and parent incarnation on session eligibility', async () => {
    let resolveCount = 0;
    let driftOnStarter = false;
    const space = createSpaceService({
      path: testPath,
      personal: { root: personalRoot },
      usersRoot,
      personalPartitions: { enabled: true, hostIdentity: 'host-a' },
    });
    space.registerProvider({
      id: 'shared',
      label: 'Shared',
      resolve: async () => {
        resolveCount += 1;
        const incarnation = driftOnStarter && resolveCount % 2 === 0 ? 'inc-2' : 'inc-1';
        return {
          root: sharedRoot,
          incarnation,
          providerIdentity: 'prov-1',
          supportsPersonalPartition: true,
        };
      },
    });
    const target = { kind: 'personal-in-space' as const, parentSpaceId: 'shared' };

    expect(
      await space.checkPartitionSessionEligibility!(alice, target, 'note.md', privateSessionFor(alice), signal),
    ).toEqual({ eligible: true });
    const resolved = await space.resolvePartitionForSession!(
      alice,
      target,
      'note.md',
      privateSessionFor(alice),
      signal,
    );
    expect(resolved?.location.parentSpaceId).toBe('shared');

    // Different person denied.
    expect(
      await space.checkPartitionSessionEligibility!(alice, target, 'note.md', privateSessionFor(bob), signal),
    ).toMatchObject({ eligible: false });
    await expect(
      space.resolvePartitionForSession!(alice, target, 'note.md', privateSessionFor(bob), signal),
    ).rejects.toMatchObject({ status: 403 });

    // Missing starter principal denied.
    expect(
      await space.checkPartitionSessionEligibility!(
        alice,
        target,
        'note.md',
        { sessionId: 's', audience: { visibility: 'private', sharedWithOthers: false, org: 'org-1' } },
        signal,
      ),
    ).toMatchObject({ eligible: false });

    // Team or shared audience denied.
    expect(
      await space.checkPartitionSessionEligibility!(
        alice,
        target,
        'note.md',
        { sessionId: 's', starter: alice, audience: { visibility: 'team', sharedWithOthers: false, org: 'org-1' } },
        signal,
      ),
    ).toMatchObject({ eligible: false });
    expect(
      await space.checkPartitionSessionEligibility!(
        alice,
        target,
        'note.md',
        { sessionId: 's', starter: alice, audience: { visibility: 'private', sharedWithOthers: true, org: 'org-1' } },
        signal,
      ),
    ).toMatchObject({ eligible: false });

    // Org mismatch denied.
    expect(
      await space.checkPartitionSessionEligibility!(
        alice,
        target,
        'note.md',
        privateSessionFor(alice, 'org-2'),
        signal,
      ),
    ).toMatchObject({ eligible: false });

    // Incarnation drift between requester resolution and starter check fails closed.
    resolveCount = 0;
    driftOnStarter = true;
    expect(
      await space.checkPartitionSessionEligibility!(alice, target, 'note.md', privateSessionFor(alice), signal),
    ).toMatchObject({ eligible: false });
    expect(resolveCount).toBe(2);

    // Caller tenancy / org mismatch fails closed (starter org and audience org must both match requester org).
    driftOnStarter = false;
    expect(
      await space.checkPartitionSessionEligibility!(
        alice,
        target,
        'note.md',
        privateSessionFor(aliceOrg2, 'org-1'),
        signal,
      ),
    ).toMatchObject({ eligible: false });
    expect(
      await space.checkPartitionSessionEligibility!(
        alice,
        target,
        'note.md',
        privateSessionFor(aliceNoOrg, 'org-1'),
        signal,
      ),
    ).toMatchObject({ eligible: false });
    expect(
      await space.checkPartitionSessionEligibility!(
        aliceNoOrg,
        target,
        'note.md',
        privateSessionFor(alice, undefined),
        signal,
      ),
    ).toMatchObject({ eligible: false });
    expect(
      await space.checkPartitionSessionEligibility!(
        alice,
        target,
        'note.md',
        { sessionId: 's', starter: alice, audience: { visibility: 'private', sharedWithOthers: false } },
        signal,
      ),
    ).toMatchObject({ eligible: false });
    expect(
      await space.checkPartitionSessionEligibility!(
        aliceNoOrg,
        target,
        'note.md',
        privateSessionFor(aliceNoOrg, 'org-1'),
        signal,
      ),
    ).toMatchObject({ eligible: false });
    // Matching local tenancy (no org on requester, starter, or audience) succeeds.
    expect(
      await space.checkPartitionSessionEligibility!(
        aliceNoOrg,
        target,
        'note.md',
        privateSessionFor(aliceNoOrg),
        signal,
      ),
    ).toEqual({ eligible: true });
  });

  it('pins resolvePartitionForSession to the returned partition and fails closed on rotation, revocation, or provider drift on each read', async () => {
    const target = { kind: 'personal-in-space' as const, parentSpaceId: 'shared' };
    let resolveCount = 0;
    let plan: Array<PoSpaceLocation | undefined> = [];

    const space = createSpaceService({
      path: testPath,
      personal: { root: personalRoot, coordinatorKey: 'host:local' },
      usersRoot,
      personalPartitions: { enabled: true, hostIdentity: 'host-a' },
    });
    space.registerProvider({
      id: 'shared',
      label: 'Shared',
      resolve: async () => {
        const next = plan[resolveCount];
        resolveCount += 1;
        return next;
      },
    });

    const locA: PoSpaceLocation = {
      root: sharedRoot,
      incarnation: 'inc-1',
      providerIdentity: 'prov-1',
      supportsPersonalPartition: true,
    };
    const locRotated: PoSpaceLocation = {
      root: sharedRoot,
      incarnation: 'inc-2',
      providerIdentity: 'prov-1',
      supportsPersonalPartition: true,
    };
    const locOtherProvider: PoSpaceLocation = {
      root: sharedRoot,
      incarnation: 'inc-1',
      providerIdentity: 'prov-2',
      supportsPersonalPartition: true,
    };
    const locDisabled: PoSpaceLocation = {
      root: sharedRoot,
      incarnation: 'inc-1',
      providerIdentity: 'prov-1',
      supportsPersonalPartition: false,
    };

    // Stable reads: exactly 2 resolves (requester once, starter once).
    resolveCount = 0;
    plan = [locA, locA];
    const ok = await space.resolvePartitionForSession!(alice, target, 'note.md', privateSessionFor(alice), signal);
    expect(ok?.location.parentIncarnation).toBe('inc-1');
    expect(ok?.location.providerIdentity).toBe('prov-1');
    expect(resolveCount).toBe(2);

    // Rotation after read #1 (even if reads #2 and #3 both return B) must fail closed with 403 and never return A.
    resolveCount = 0;
    plan = [locA, locRotated, locRotated];
    await expect(
      space.resolvePartitionForSession!(alice, target, 'note.md', privateSessionFor(alice), signal),
    ).rejects.toMatchObject({ status: 403 });
    expect(resolveCount).toBe(2);

    // Revocation on read #1 returns undefined.
    resolveCount = 0;
    plan = [undefined, locA];
    expect(
      await space.resolvePartitionForSession!(alice, target, 'note.md', privateSessionFor(alice), signal),
    ).toBeUndefined();
    expect(resolveCount).toBe(1);

    // Revocation on read #2 fails closed with 403.
    resolveCount = 0;
    plan = [locA, undefined];
    await expect(
      space.resolvePartitionForSession!(alice, target, 'note.md', privateSessionFor(alice), signal),
    ).rejects.toMatchObject({ status: 403 });
    expect(resolveCount).toBe(2);

    // supportsPersonalPartition flipped to false on read #2 fails closed with 403.
    resolveCount = 0;
    plan = [locA, locDisabled];
    await expect(
      space.resolvePartitionForSession!(alice, target, 'note.md', privateSessionFor(alice), signal),
    ).rejects.toMatchObject({ status: 403 });
    expect(resolveCount).toBe(2);

    // Provider collision / drift (same parentSpaceId + same incarnation, different providerIdentity) fails closed.
    resolveCount = 0;
    plan = [locA, locOtherProvider];
    await expect(
      space.resolvePartitionForSession!(alice, target, 'note.md', privateSessionFor(alice), signal),
    ).rejects.toMatchObject({ status: 403 });
    expect(resolveCount).toBe(2);

    resolveCount = 0;
    plan = [locA, locOtherProvider];
    expect(
      await space.checkPartitionSessionEligibility!(alice, target, 'note.md', privateSessionFor(alice), signal),
    ).toMatchObject({ eligible: false });
    expect(resolveCount).toBe(2);
  });

  it('prevents provider collision when two providers share parentSpaceId and incarnation', async () => {
    const target = { kind: 'personal-in-space' as const, parentSpaceId: 'shared' };
    const makeSpace = (providerIdentity: string) => {
      const s = createSpaceService({
        path: testPath,
        personal: { root: personalRoot, coordinatorKey: 'host:local' },
        usersRoot,
        personalPartitions: { enabled: true, hostIdentity: 'host-a' },
      });
      s.registerProvider({
        id: 'shared',
        label: 'Shared',
        resolve: async () => ({
          root: sharedRoot,
          incarnation: 'inc-1',
          providerIdentity,
          supportsPersonalPartition: true,
        }),
      });
      return s;
    };

    const partA = await makeSpace('prov-1').resolvePartition!(alice, target, signal);
    const partB = await makeSpace('prov-2').resolvePartition!(alice, target, signal);
    expect(partA).toBeDefined();
    expect(partB).toBeDefined();
    expect(partA!.providerIdentity).toBe('prov-1');
    expect(partB!.providerIdentity).toBe('prov-2');
    expect(partA!.partitionId).not.toBe(partB!.partitionId);
    expect(partA!.root).not.toBe(partB!.root);
  });
});
