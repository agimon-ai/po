import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {
  PoSpaceCaller,
  PoSpaceMutationCoordinator,
  PoSpaceSessionDirectory,
  PoSpaceSessionTarget,
} from '@agimon-ai/po-core/platform';
import { FileError } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createSpaceAuditProvider } from '../../src/services/auditResource';
import { createSpaceService } from '../../src/services/space';
import { createSpaceApi } from '../../src/services/spaceApi';

const testPath = createNodePlatform().path;

const signal = new AbortController().signal;
const ownerCaller: PoSpaceCaller = {};

let home: string;
let personal: string;
let usersRoot: string;

beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'po-space-mut-'));
  personal = path.join(home, 'personal');
  usersRoot = path.join(home, 'users');
  mkdirSync(personal, { recursive: true, mode: 0o700 });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function makeFs() {
  return createNodePlatform({ homeDirectory: home }).env(home);
}

function createLockCoordinator(): PoSpaceMutationCoordinator {
  const queues = new Map<string, Promise<unknown>>();
  return {
    async run<T>(key: string, task: () => Promise<T>): Promise<T> {
      const prev = queues.get(key) ?? Promise.resolve();
      const next = prev.catch(() => undefined).then(() => task());
      queues.set(key, next);
      try {
        return await next;
      } finally {
        if (queues.get(key) === next) queues.delete(key);
      }
    },
  };
}

describe('Space audit path lookup', () => {
  it('skips enumeration and reads only the matching custom manifest once', async () => {
    const fs = makeFs();
    const space = createSpaceService({ path: testPath, personal: { root: personal }, usersRoot }, fs);
    await space.createSpace(ownerCaller, 'Other', signal);
    const { id } = await space.createSpace(ownerCaller, 'Notes', signal);
    const root = (await space.resolve(ownerCaller, id, signal))!.root;
    const read = vi.spyOn(fs, 'readTextFile');
    const spaces = vi.spyOn(space, 'spaces');
    const resolve = vi.fn(async () => ({ root: home }));
    space.registerProvider({ id: 'outer', label: 'Outer', resolve });
    const audit = createSpaceAuditProvider({ path: testPath, caller: ownerCaller, space: () => space });
    const lookup = (file: string) => audit.canonicalize({ kind: 'file', path: file });
    expect(await lookup(path.join(personal, 'a'))).toMatchObject({ kind: 'host.artifact' });
    expect(await lookup(path.join(usersRoot, '.metadata', 'a'))).toMatchObject({ id: 'users/.metadata/a' });
    expect(read).not.toHaveBeenCalled();
    expect(await lookup(path.join(root, 'a'))).toMatchObject({ scope: expect.stringMatching(id + ':'), id: 'a' });
    expect(read).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(spaces).not.toHaveBeenCalled();
  });

  it('checks arbitrary provider roots once per miss, in order, without caching grants', async () => {
    const space = createSpaceService({ path: testPath, personal: { root: personal }, usersRoot });
    let allowed = true;
    const first = vi.fn(async () => (allowed ? { root: path.join(home, 'project') } : undefined));
    const second = vi.fn(async () => ({ root: path.join(home, 'project', 'nested') }));
    space.registerProvider({ id: 'first', label: 'First', resolve: first });
    space.registerProvider({ id: 'second', label: 'Second', resolve: second });
    const audit = createSpaceAuditProvider({ path: testPath, caller: ownerCaller, space: () => space });
    const input = { kind: 'file', path: path.join(home, 'project', 'nested', 'file') };
    const miss = { ...input, path: path.join(home, 'project2', 'a') };
    const legacy = createSpaceAuditProvider({
      path: testPath,
      caller: ownerCaller,
      space: () => ({ ...space, findSpaceFile: undefined }),
    });
    expect(await legacy.canonicalize(miss)).toBeUndefined();
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledTimes(2);
    first.mockClear();
    second.mockClear();
    expect(await audit.canonicalize(miss)).toBeUndefined();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    const ref = await audit.canonicalize(input);
    expect(ref).toMatchObject({ id: 'nested/file' });
    expect(second).toHaveBeenCalledTimes(1);
    allowed = false;
    expect(await audit.canRead(ref!)).toBe(false);
    expect(await audit.canonicalize(input)).toMatchObject({ id: 'file' });
  });
});

describe('po-space mutations, trash, coordination & session authorization', () => {
  it('supports custom space CRUD, protects Personal, preserves stable IDs on rename, and restores deleted spaces with original ID', async () => {
    const fs = makeFs();
    const space = createSpaceService({ path: testPath, personal: { root: personal }, usersRoot }, fs);

    const created = await space.createSpace(ownerCaller, 'Product Specs', signal);
    expect(created.id).toBe('product-specs');
    expect(created.kind).toBe('custom');
    expect(created.capabilities.renameSpace).toBe(true);
    expect(created.capabilities.deleteSpace).toBe(true);

    // Personal cannot be renamed or deleted.
    await expect(space.renameSpace(ownerCaller, 'personal', 'Mine', signal)).rejects.toMatchObject({ status: 403 });
    await expect(space.deleteSpace(ownerCaller, 'personal', undefined, signal)).rejects.toMatchObject({ status: 403 });

    // Write a file into custom space, rename space, confirm ID and file still resolve.
    const written = await space.writeFile(
      ownerCaller,
      created.id,
      'draft.md',
      new TextEncoder().encode('# Draft v1'),
      { createOnly: true },
      signal,
    );
    expect(written.path).toBe('draft.md');
    expect(written.sha256).toMatch(/^[0-9a-f]{64}$/u);

    const renamed = await space.renameSpace(ownerCaller, created.id, 'Specs Archive', signal);
    expect(renamed.id).toBe('product-specs');
    expect(renamed.label).toBe('Specs Archive');

    const listed = await space.list(ownerCaller, created.id, signal);
    expect(listed.items.map((i) => i.path)).toEqual(['draft.md']);

    await expect(space.deleteSpace(ownerCaller, created.id, '0'.repeat(64), signal)).rejects.toMatchObject({
      status: 409,
    });
    expect(await space.list(ownerCaller, created.id, signal)).toEqual(listed);
    expect(await space.listTrash(ownerCaller, signal)).toEqual([]);

    // Delete custom space -> moves to trash -> restore preserves original ID and file bytes.
    const deleted = await space.deleteSpace(ownerCaller, created.id, listed.inventoryDigest, signal);
    expect(deleted.trashEntry.kind).toBe('space');
    expect(deleted.trashEntry.spaceId).toBe('product-specs');
    expect(await space.resolve(ownerCaller, created.id, signal)).toBeUndefined();

    const restored = await space.restoreTrash(ownerCaller, deleted.trashEntry.entryId, undefined, signal);
    expect(restored).toEqual({ restoredKind: 'space', spaceId: 'product-specs', label: 'Specs Archive' });
    const restoredList = await space.list(ownerCaller, 'product-specs', signal);
    expect(restoredList.items.map((i) => i.path)).toEqual(['draft.md']);
  });

  it('restores a renamed space alongside a live space with the same label only on request', async () => {
    const space = createSpaceService({ path: testPath, personal: { root: personal }, usersRoot }, makeFs());
    const { id } = await space.createSpace(ownerCaller, 'Drafts', signal);
    const live = await space.createSpace(ownerCaller, 'Notes', signal);
    await expect(space.createSpace(ownerCaller, ' notes ', signal)).rejects.toMatchObject({ status: 409 });
    await expect(space.renameSpace(ownerCaller, id, 'NOTES', signal)).rejects.toMatchObject({ status: 409 });
    await space.renameSpace(ownerCaller, id, 'Archive', signal);
    const { trashEntry } = await space.deleteSpace(ownerCaller, id, undefined, signal);
    const replacement = await space.createSpace(ownerCaller, 'Archive', signal);
    await expect(space.restoreTrash(ownerCaller, trashEntry.entryId, undefined, signal)).rejects.toMatchObject({
      status: 409,
    });
    expect(await space.listTrash(ownerCaller, signal)).toEqual([trashEntry]);
    expect(await space.restoreTrash(ownerCaller, trashEntry.entryId, { renameOnConflict: true }, signal)).toEqual({
      restoredKind: 'space',
      spaceId: id,
      label: 'Archive (restored)',
    });
    expect((await space.spaces(ownerCaller, signal)).slice(1)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id, label: 'Archive (restored)' }),
        expect.objectContaining({ id: live.id, label: 'Notes' }),
        expect.objectContaining({ id: replacement.id, label: 'Archive' }),
      ]),
    );
  });
  it('enforces conditional SHA-256 writes, non-clobbering rename/move, restore collision preservation, and permanent purge', async () => {
    const fs = makeFs();
    const space = createSpaceService({ path: testPath, personal: { root: personal }, usersRoot }, fs);

    await space.createFolder(ownerCaller, 'personal', 'docs', signal);
    const v1 = await space.writeFile(
      ownerCaller,
      'personal',
      'docs/note.md',
      new TextEncoder().encode('v1'),
      { createOnly: true },
      signal,
    );
    await expect(space.createFolder(ownerCaller, 'personal', 'docs/note.md', signal)).rejects.toMatchObject({
      status: 409,
    });
    writeFileSync(path.join(personal, 'docs/taken.md'), 'keep me');
    await expect(
      space.renameEntry(ownerCaller, 'personal', 'docs/note.md', 'docs/taken.md', signal),
    ).rejects.toMatchObject({
      status: 409,
    });
    expect(readFileSync(path.join(personal, 'docs/note.md'), 'utf8')).toBe('v1');
    expect(readFileSync(path.join(personal, 'docs/taken.md'), 'utf8')).toBe('keep me');

    // Duplicate createOnly -> 409
    await expect(
      space.writeFile(
        ownerCaller,
        'personal',
        'docs/note.md',
        new TextEncoder().encode('v2'),
        { createOnly: true },
        signal,
      ),
    ).rejects.toMatchObject({ status: 409 });

    // Stale expectedSha256 -> 409
    await expect(
      space.writeFile(
        ownerCaller,
        'personal',
        'docs/note.md',
        new TextEncoder().encode('v2'),
        { expectedSha256: '0'.repeat(64) },
        signal,
      ),
    ).rejects.toMatchObject({ status: 409 });

    // Matching expectedSha256 -> succeeds
    const v2 = await space.writeFile(
      ownerCaller,
      'personal',
      'docs/note.md',
      new TextEncoder().encode('v2'),
      { expectedSha256: v1.sha256 },
      signal,
    );
    expect(v2.sha256).not.toBe(v1.sha256);

    // Delete file, then recreate live file with same name -> restore collides with 409 keeping both intact
    const del = await space.deleteEntry(ownerCaller, 'personal', 'docs/note.md', undefined, signal);
    // Writing with expectedSha256 after delete must fail with 404 (never recreate deleted file)
    await expect(
      space.writeFile(
        ownerCaller,
        'personal',
        'docs/note.md',
        new TextEncoder().encode('v3'),
        { expectedSha256: v2.sha256 },
        signal,
      ),
    ).rejects.toMatchObject({ status: 404 });

    await space.writeFile(
      ownerCaller,
      'personal',
      'docs/note.md',
      new TextEncoder().encode('live-copy'),
      { createOnly: true },
      signal,
    );
    await expect(space.restoreTrash(ownerCaller, del.trashEntry.entryId, undefined, signal)).rejects.toMatchObject({
      status: 409,
    });
    // Both live and deleted remain intact
    expect(readFileSync(path.join(personal, 'docs/note.md'), 'utf8')).toBe('live-copy');
    expect((await space.listTrash(ownerCaller, signal)).length).toBe(1);

    // Restore with renameOnConflict preserves both copies
    const restoredCopy = await space.restoreTrash(
      ownerCaller,
      del.trashEntry.entryId,
      { renameOnConflict: true },
      signal,
    );
    expect(restoredCopy.path).toBe('docs/note (restored).md');
    expect(readFileSync(path.join(personal, 'docs/note.md'), 'utf8')).toBe('live-copy');
    expect(readFileSync(path.join(personal, 'docs/note (restored).md'), 'utf8')).toBe('v2');

    // Permanent purge removes trash entry
    const del2 = await space.deleteEntry(ownerCaller, 'personal', 'docs/note (restored).md', undefined, signal);
    await space.purgeTrash(ownerCaller, del2.trashEntry.entryId, signal);
    expect(await space.listTrash(ownerCaller, signal)).toEqual([]);
  });

  it('does not alter files when a move source is missing or the destination cannot accept the copy', async () => {
    const space = createSpaceService({ path: testPath, personal: { root: personal }, usersRoot }, makeFs());
    const target = await space.createSpace(ownerCaller, 'Target', signal);
    const destination = (await space.resolve(ownerCaller, target.id, signal))!.root;
    writeFileSync(path.join(personal, 'note.bin'), Uint8Array.of(0, 255, 42));
    writeFileSync(path.join(destination, 'taken'), 'destination bytes');

    await expect(
      space.moveEntry(ownerCaller, 'personal', 'missing.bin', target.id, 'new.bin', signal),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      space.moveEntry(ownerCaller, 'personal', 'note.bin', target.id, 'taken', signal),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      space.moveEntry(ownerCaller, 'personal', 'note.bin', target.id, 'taken/note.bin', signal),
    ).rejects.toMatchObject({ status: 503, message: expect.stringContaining('Could not prepare destination') });

    expect([...readFileSync(path.join(personal, 'note.bin'))]).toEqual([0, 255, 42]);
    expect(readFileSync(path.join(destination, 'taken'), 'utf8')).toBe('destination bytes');
    expect((await space.list(ownerCaller, target.id, signal)).items.map((item) => item.path)).toEqual(['taken']);
  });

  it.each(['verification', 'source removal'] as const)(
    'preserves source bytes after a move %s failure',
    async (failure) => {
      const fs = makeFs();
      const source = path.join(personal, 'note.bin');
      const bytes = Uint8Array.of(0, 255, 42);
      writeFileSync(source, bytes);
      const space = createSpaceService({ path: testPath, personal: { root: personal }, usersRoot }, fs);
      const target = await space.createSpace(ownerCaller, 'Target', signal);
      const destination = path.join((await space.resolve(ownerCaller, target.id, signal))!.root, 'copied.bin');
      if (failure === 'verification') {
        const writeFile = fs.writeFile.bind(fs);
        vi.spyOn(fs, 'writeFile').mockImplementation((file, data, context) =>
          writeFile(file, file === destination ? Uint8Array.of(1) : data, context),
        );
      } else {
        const remove = fs.remove.bind(fs);
        vi.spyOn(fs, 'remove').mockImplementation(async (file, options, context) =>
          file === source
            ? {
                ok: false,
                error: new FileError({ code: 'permission_denied', message: 'Removal denied' }),
              }
            : remove(file, options, context),
        );
      }

      const move = space.moveEntry(ownerCaller, 'personal', 'note.bin', target.id, 'copied.bin', signal);
      if (failure === 'verification') {
        await expect(move).rejects.toMatchObject({
          status: 503,
          message: 'Verification failed after copying to destination.',
        });
        expect((await space.list(ownerCaller, target.id, signal)).items).toEqual([]);
      } else {
        await expect(move).resolves.toEqual({
          path: 'copied.bin',
          reference: '@space:target/copied.bin',
          partial: 'Copied to Target, but the original in Personal could not be removed.',
        });
        expect([...readFileSync(destination)]).toEqual([...bytes]);
      }
      expect([...readFileSync(source)]).toEqual([...bytes]);
    },
  );

  it('serializes owner and session bindings addressing the same org shelf by physical coordinatorKey', async () => {
    const fs = makeFs();
    const sharedShelf = path.join(home, 'physical-org-shelf');
    const sessionArtifacts = path.join(home, 'session-artifacts');
    mkdirSync(sharedShelf, { recursive: true, mode: 0o700 });
    mkdirSync(sessionArtifacts, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(sharedShelf, 'existing.md'), 'old');
    writeFileSync(path.join(sessionArtifacts, 'incoming.md'), 'new-ingress');

    const sharedCoordinator = createLockCoordinator();
    const physicalKey = 'r2:PO_ARTIFACTS:orgs/acme/shelf/';

    // Two independent service instances (simulating PoOwnerObject + PoSessionObject)
    const ownerSpace = createSpaceService(
      { path: testPath, personal: { root: personal }, usersRoot },
      fs,
      sharedCoordinator,
    );
    const sessionSpace = createSpaceService(
      { path: testPath, personal: { root: personal }, usersRoot },
      fs,
      sharedCoordinator,
    );

    // Both resolve the same physical shelf with the same physical coordinatorKey
    ownerSpace.registerProvider({
      id: 'shared',
      label: 'Shared',
      capabilities: { writeFiles: true, deleteFiles: true, moveIn: true, moveOut: true },
      resolve: async () => ({ root: sharedShelf, coordinatorKey: physicalKey }),
    });
    sessionSpace.registerProvider({
      id: 'shared',
      label: 'Shared',
      capabilities: { writeFiles: true, deleteFiles: true, moveIn: true, moveOut: true },
      resolve: async () => ({ root: sharedShelf, coordinatorKey: physicalKey }),
    });

    const initialList = await ownerSpace.list(ownerCaller, 'shared', signal);
    // Move an artifact in first, then attempt delete with stale digest -> must reject with 409!
    await sessionSpace.moveIn(ownerCaller, 'shared', { root: sessionArtifacts, path: 'incoming.md' }, signal);
    await expect(
      ownerSpace.deleteEntry(ownerCaller, 'shared', 'existing.md', initialList.inventoryDigest, signal),
    ).rejects.toMatchObject({ status: 409 });
    // New file survived!
    expect(readFileSync(path.join(sharedShelf, 'incoming.md'), 'utf8')).toBe('new-ingress');
  });

  it('evaluates source-specific POST /picker-sessions (Shared vs Personal) and enforces session-scoped transcript reads', async () => {
    const fs = makeFs();
    const sharedRoot = path.join(home, 'shared-org');
    mkdirSync(sharedRoot, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(personal, 'secret.md'), 'owner-personal-secret');
    writeFileSync(path.join(sharedRoot, 'team.md'), 'org-shared-doc');

    const ann: PoSpaceCaller = { principal: { issuer: 'https://id', subject: 'ann' }, org: 'acme' };
    const bob: PoSpaceCaller = { principal: { issuer: 'https://id', subject: 'bob' }, org: 'acme' };

    const space = createSpaceService({ path: testPath, personal: { root: personal }, usersRoot }, fs);
    space.registerProvider({
      id: 'shared',
      label: 'Shared',
      resolve: async (c) => (c.org === 'acme' ? { root: sharedRoot } : undefined),
    });

    let audienceWidened = false;
    const targetFor = (sessionId: string): PoSpaceSessionTarget | undefined => {
      if (sessionId === 's-private') {
        return {
          sessionId: 's-private',
          starter: ann,
          audience: {
            visibility: audienceWidened ? 'team' : 'private',
            sharedWithOthers: audienceWidened,
            org: 'acme',
          },
        };
      }
      if (sessionId === 's-team') {
        return {
          sessionId: 's-team',
          starter: ann,
          audience: { visibility: 'team', sharedWithOthers: true, org: 'acme' },
        };
      }
      return undefined;
    };

    const sessions: PoSpaceSessionDirectory = {
      async listForCaller() {
        return [
          { id: 's-private', name: 'Private Session', detail: 'ready', state: 'idle', target: targetFor('s-private')! },
          { id: 's-team', name: 'Team Standup', detail: 'running', state: 'running', target: targetFor('s-team')! },
        ];
      },
      async resolveTarget(_caller, sessionId) {
        return targetFor(sessionId);
      },
    };

    const app = createSpaceApi(space, fs, { path: testPath, sessions });
    const annHeaders = {
      'x-po-api-caller-locality': 'remote',
      'x-po-api-caller-device-id': 'paired',
      'x-po-api-caller-step-up': 'verified',
      'x-po-api-caller-federation': JSON.stringify({
        principal: { issuer: 'https://id', subject: 'ann' },
        org: 'acme',
        device: { keyId: 'dev-1' },
      }),
    };
    const bobHeaders = {
      ...annHeaders,
      'x-po-api-caller-federation': JSON.stringify({
        principal: { issuer: 'https://id', subject: 'bob' },
        org: 'acme',
        device: { keyId: 'dev-2' },
      }),
    };

    // Write ann's personal file
    await space.writeFile(
      ann,
      'personal',
      'mine.md',
      new TextEncoder().encode('ann-only'),
      { createOnly: true },
      signal,
    );

    // Picker for Shared: BOTH s-private and s-team are eligible!
    const sharedPicker = await app.request('/picker-sessions', {
      method: 'POST',
      headers: { ...annHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ spaceId: 'shared', path: 'team.md' }),
    });
    expect(sharedPicker.status).toBe(200);
    const sharedRows = ((await sharedPicker.json()) as { sessions: { id: string; eligible: boolean }[] }).sessions;
    expect(sharedRows.find((r) => r.id === 's-team')?.eligible).toBe(true);

    // Switching to Personal for the SAME target session s-team: s-team is ineligible!
    const personalPicker = await app.request('/picker-sessions', {
      method: 'POST',
      headers: { ...annHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ spaceId: 'personal', path: 'mine.md' }),
    });
    expect(personalPicker.status).toBe(200);
    const personalRows = (
      (await personalPicker.json()) as { sessions: { id: string; eligible: boolean; ineligibleReason?: string }[] }
    ).sessions;
    expect(personalRows.find((r) => r.id === 's-private')?.eligible).toBe(true);
    expect(personalRows.find((r) => r.id === 's-team')?.eligible).toBe(false);
    expect(personalRows.find((r) => r.id === 's-team')?.ineligibleReason).toContain('wider than Personal');

    // Session-scoped transcript read succeeds for ann in s-private
    const okPreview = await app.request('/sessions/s-private/preview?space=personal&path=mine.md', {
      headers: annHeaders,
    });
    expect(okPreview.status).toBe(200);
    expect(((await okPreview.json()) as { content: string }).content).toBe('ann-only');

    const contentUrl = '/sessions/s-private/content?space=personal&path=mine.md';
    const eligibleRead = await app.request(contentUrl, { headers: annHeaders });
    expect(eligibleRead.status).toBe(200);
    expect(await eligibleRead.text()).toBe('ann-only');

    const staleRead = await app.request(contentUrl.replace('s-private', 's-missing'), { headers: annHeaders });
    expect(staleRead.status).toBe(404);
    expect(await staleRead.text()).not.toContain('ann-only');

    const bobRead = await app.request(contentUrl, { headers: bobHeaders });
    expect(bobRead.status).toBe(403);
    expect(await bobRead.text()).not.toContain('ann-only');

    // The URL that worked before an audience change must no longer serve the bytes.
    audienceWidened = true;
    const widenedRead = await app.request(contentUrl, { headers: annHeaders });
    expect(widenedRead.status).toBe(403);
    expect(await widenedRead.text()).not.toContain('ann-only');

    // Verify bob's own space is isolated from ann's
    await space.writeFile(
      bob,
      'personal',
      'mine.md',
      new TextEncoder().encode('bob-only'),
      { createOnly: true },
      signal,
    );
    const bobOwn = await app.request('/preview?space=personal&path=mine.md', { headers: bobHeaders });
    expect(((await bobOwn.json()) as { content: string }).content).toBe('bob-only');
  });
});

it('bounds outstanding directory reads across levels and returns a stable inventory', async () => {
  let active = 0,
    peak = 0,
    reads = 0;
  const wait = async () => {
    reads++;
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    active--;
  };
  for (let i = 0; i < 24; i++) {
    const dir = path.join(personal, String(i % 6), String(i));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'file'), 'x');
  }
  const fs = makeFs();
  const list = fs.listDir.bind(fs);
  vi.spyOn(fs, 'listDir').mockImplementation(async (dir, ctx) => {
    await wait();
    return list(dir, ctx);
  });
  const space = createSpaceService({ path: testPath, personal: { root: personal }, usersRoot }, fs);
  const samples: number[] = [];
  const heap = process.memoryUsage().heapUsed;
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    const result = await space.list(ownerCaller, 'personal', signal);
    samples.push(performance.now() - start);
    expect(result.items).toHaveLength(24);
    expect(result.folders).toHaveLength(30);
  }
  samples.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      median: samples[10],
      p95: samples[18],
      reads,
      peak,
      active,
      heapDelta: process.memoryUsage().heapUsed - heap,
    }),
  );
  expect(reads).toBe(620);
  expect(active).toBe(0);
  expect(peak).toBeGreaterThan(1);
  expect(peak).toBeLessThanOrEqual(8);
});
