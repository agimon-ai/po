import { PO_PERSONAL_SPACE } from '@agimon-ai/po-core/platform';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_AUDIT_STORE_CONTRACT,
  PO_HUMAN_IDENTITY_CONTRACT,
  type AuditStoreMutation,
  type AuditTrailService,
  type CommittedAuditMutation,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Context, Effect, Path } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import route from '../../src/extensions/(backend)/api/space/route.server';
import root from '../../src/extensions/(backend)/root.server';
import { createSpaceAuditProvider } from '../../src/services/auditResource';
import type { StreamingSpaceService } from '../../src/services/space';
import { createSpaceApi } from '../../src/services/spaceApi';

const testPath = createNodePlatform().path;

function createRecorder() {
  const recorded: CommittedAuditMutation[] = [];
  const trail: AuditTrailService = {
    async recordCommitted(input) {
      recorded.push(input);
    },
    async history() {
      return { entries: [] };
    },
  };
  return { recorded, trail };
}

describe('po-space audit resource provider', () => {
  it('canonicalizes space.file refs and @space: prefixes and rejects invalid inputs', async () => {
    const provider = createSpaceAuditProvider({
      path: testPath,
      space: () => ({ resolve: async () => ({ root: '/private' }) }) as unknown as StreamingSpaceService,
      caller: {},
    });

    expect(await provider.canonicalize({ kind: 'space.file', space: 'team-1', id: 'notes/a.md' })).toEqual({
      kind: 'space.file',
      scope: expect.stringMatching(/^team-1:[a-f0-9]{64}$/),
      id: 'notes/a.md',
    });
    expect(await provider.canonicalize({ kind: 'space.file', id: 'notes/a.md' })).toEqual({
      kind: 'host.artifact',
      scope: expect.stringMatching(PO_PERSONAL_SPACE + ':'),
      id: 'notes/a.md',
    });
    expect(await provider.canonicalize({ kind: 'file', path: '@space:team-1/notes/a.md' })).toEqual({
      kind: 'space.file',
      scope: expect.stringMatching(/^team-1:[a-f0-9]{64}$/),
      id: 'notes/a.md',
    });
    expect(await provider.canonicalize({ kind: 'file', path: 'space:team-1/notes/a.md' })).toEqual({
      kind: 'space.file',
      scope: expect.stringMatching(/^team-1:[a-f0-9]{64}$/),
      id: 'notes/a.md',
    });
    expect(await provider.canonicalize({ kind: 'space.file', space: 'team-1', id: '../escape.md' })).toBeUndefined();
    expect(await provider.canonicalize({ kind: 'file', path: '@space:bad/../escape.md' })).toBeUndefined();
    expect(await provider.canonicalize({ kind: 'file', path: '/abs/path.md' })).toBeUndefined();
  });

  it('resolves mounted files and Personal aliases to the same opaque owner', async () => {
    const provider = createSpaceAuditProvider({
      path: testPath,
      caller: {},
      space: () =>
        ({
          spaces: async () => [{ id: 'personal' }],
          resolve: async () => ({ root: '/private/user' }),
        }) as unknown as StreamingSpaceService,
    });
    const personal = await provider.canonicalize({ kind: 'file', path: '@space:personal/note.md' });
    expect(personal?.kind).toBe('host.artifact');
    expect(await provider.canonicalize({ kind: 'file', path: '/private/user/note.md' })).toEqual(personal);
    expect(await provider.canonicalize({ kind: 'file', path: '/private/user2/note.md' })).toBeUndefined();
  });

  it('checks live space.resolve and fails closed when unavailable or denied', async () => {
    const resolve = vi.fn(async (_caller: unknown, id: string) =>
      id === 'allowed' ? { root: '/tmp/allowed', info: { id } } : undefined,
    );
    const provider = createSpaceAuditProvider({
      path: testPath,
      space: () => ({ resolve }) as unknown as StreamingSpaceService,
      caller: {},
    });

    const ref = await provider.canonicalize({ kind: 'space.file', space: 'allowed', id: 'a.md' });
    expect(await provider.canRead(ref!)).toBe(true);
    resolve.mockResolvedValue(undefined);
    expect(await provider.canRead(ref!)).toBe(false);
    expect(await provider.canRead({ kind: 'space.file', scope: 'denied', id: 'a.md' })).toBe(false);
    expect(await provider.canRead({ kind: 'space.file', scope: 'allowed', id: '../a.md' })).toBe(false);

    const unavailable = createSpaceAuditProvider({ path: testPath, space: () => undefined, caller: {} });
    expect(await unavailable.canRead({ kind: 'space.file', scope: 'allowed', id: 'a.md' })).toBe(false);
  });
});

describe('po-space HTTP API audit instrumentation', () => {
  function createMockSpace(): StreamingSpaceService {
    return {
      spaces: vi.fn(async () => []),
      resolve: vi.fn(async () => undefined),
      moveIn: vi.fn(),
      createSpace: vi.fn(),
      renameSpace: vi.fn(),
      deleteSpace: vi.fn(),
      listEntries: vi.fn(async () => ({ entries: [], inventoryDigest: 'abc' })),
      createFolder: vi.fn(async (_c, _s, path) => ({ path, name: path, modifiedAt: 1 })),
      createFile: vi.fn(),
      writeFile: vi.fn(async () => ({ path: 'doc.md', sha256: 'a'.repeat(64), size: 3 })),
      renameEntry: vi.fn(async (_c, _s, _from, to) => ({ path: to, kind: 'file' as const })),
      moveEntry: vi.fn(async (_c, _fs, from, _ts, to) => ({
        path: to ?? from,
        reference: `@space:dst/${to ?? from}`,
      })),
      deleteEntry: vi.fn(async (_c, spaceId, originalPath) => ({
        trashEntry: {
          entryId: 'e1',
          kind: 'file' as const,
          spaceId,
          spaceLabel: 'Space',
          originalPath,
          name: originalPath,
          deletedAt: 1,
          itemCount: 1,
          size: 3,
        },
      })),
      listTrash: vi.fn(async () => []),
      restoreTrash: vi.fn(async () => ({ restoredKind: 'file' as const, spaceId: 'personal', path: 'doc.md' })),
      purgeTrash: vi.fn(async () => undefined),
    } as unknown as StreamingSpaceService;
  }

  it('records create, update, rename, move, trash, and restore with caller: null when unstamped', async () => {
    const space = createMockSpace();
    const { recorded, trail } = createRecorder();
    const app = createSpaceApi(space, undefined, { path: testPath, auditTrail: () => trail });

    expect(
      (
        await app.request('/folders', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ space: 's1', path: 'notes' }),
        })
      ).status,
    ).toBe(201);

    expect(
      (
        await app.request('/content?space=s1&path=doc.md', {
          method: 'PUT',
          headers: { 'x-create-only': 'true' },
          body: 'hi',
        })
      ).status,
    ).toBe(200);

    expect((await app.request('/content?space=s1&path=doc.md', { method: 'PUT', body: 'hi2' })).status).toBe(200);

    expect(
      (
        await app.request('/rename', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ space: 's1', fromPath: 'doc.md', toPath: 'doc2.md' }),
        })
      ).status,
    ).toBe(200);

    // No-op rename should not record.
    expect(
      (
        await app.request('/rename', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ space: 's1', fromPath: 'same.md', toPath: 'same.md' }),
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await app.request('/move', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fromSpace: 's1', fromPath: 'doc2.md', toSpace: 's2', toPath: 'moved.md' }),
        })
      ).status,
    ).toBe(200);

    expect((await app.request('/content?space=s2&path=moved.md', { method: 'DELETE' })).status).toBe(200);

    expect(
      (
        await app.request('/trash/e1/restore', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        })
      ).status,
    ).toBe(200);

    expect(recorded.map((entry) => entry.action)).toEqual([
      'create',
      'create',
      'update',
      'move',
      'move',
      'trash',
      'restore',
    ]);
    expect(recorded.every((entry) => entry.producer === 'po-space' && entry.caller === null)).toBe(true);
    expect(recorded[2]!.revisionRef).toBe('a'.repeat(16));
    expect(recorded[3]!.previousResource).toEqual({ kind: 'space.file', space: 's1', id: 'doc.md' });
    expect(recorded[4]!.previousResource).toEqual({ kind: 'space.file', space: 's1', id: 'doc2.md' });
    expect(recorded[4]!.resource).toEqual({ kind: 'space.file', space: 's2', id: 'moved.md' });
  });

  it('records copy on partial move and preserves committed writes when audit fails', async () => {
    const space = createMockSpace();
    (space.moveEntry as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      path: 'moved.md',
      reference: '@space:s2/moved.md',
      partial: 'Could not remove source.',
    });
    const { recorded, trail } = createRecorder();
    const app = createSpaceApi(space, undefined, { path: testPath, auditTrail: () => trail });

    expect(
      (
        await app.request('/move', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ fromSpace: 's1', fromPath: 'doc.md', toSpace: 's2', toPath: 'moved.md' }),
        })
      ).status,
    ).toBe(200);
    expect(recorded[0]!.action).toBe('copy');

    const failingTrail: AuditTrailService = {
      async recordCommitted() {
        throw new Error('store down');
      },
      async history() {
        return { entries: [] };
      },
    };
    const resilientApp = createSpaceApi(space, undefined, { path: testPath, auditTrail: () => failingTrail });
    expect((await resilientApp.request('/content?space=s1&path=doc.md', { method: 'PUT', body: 'ok' })).status).toBe(
      200,
    );
  });
});

it('wires host writes to the session partition, isolates private roots and bounds retries', async () => {
  const space = {
    resolve: async (caller: { principal?: { subject: string } }) => ({
      root: '/private/' + (caller.principal?.subject ?? 'owner'),
    }),
    writeFile: async () => ({ path: 'doc.md', sha256: 'a'.repeat(64), size: 3 }),
  } as unknown as StreamingSpaceService;
  const append = vi.fn(async (_input: AuditStoreMutation) => {}).mockRejectedValueOnce(new Error('retry'));
  const resolve = vi.fn(async () => ({ profileId: 'verified', name: 'Name' }));
  const scope = {
    resolve: (contract: unknown) =>
      contract === PO_AUDIT_STORE_CONTRACT
        ? { append }
        : contract === PO_HUMAN_IDENTITY_CONTRACT
          ? { resolve }
          : undefined,
  };
  const api = await Effect.runPromise(
    Effect.provideService(route.make, root.tag, { space, scope } as never).pipe(
      Effect.provide(Path.layer),
      Effect.provideService(PoInvocation, { runExit: Effect.runPromiseExitWith(Context.empty()) }),
    ),
  );
  const handler = api.start({} as never);
  const principal = { issuer: 'https://id', subject: 'ann' };
  const headers = {
    'x-po-api-caller-locality': 'remote',
    'x-po-api-caller-device-id': 'device',
    'x-po-api-caller-step-up': 'verified',
    'x-po-api-caller-federation': JSON.stringify({ principal, org: 'org', device: { keyId: 'key' } }),
  };
  const write = async (headers: Record<string, string>) =>
    handler.fetch(
      new Request('https://host/content?space=personal&path=doc.md', { method: 'PUT', body: 'abc', headers }),
    );
  expect((await write(headers)).status).toBe(200);
  expect(append).toHaveBeenCalledTimes(2);
  const entry = append.mock.calls[0]![0];
  expect(append.mock.calls[1]![0]).toEqual(entry);
  const provider = createSpaceAuditProvider({ path: testPath, space: () => space, caller: { principal } });
  const ref = await provider.canonicalize({ kind: 'space.file', id: 'doc.md' });
  expect(entry.resource).toEqual(ref);
  expect(entry.partition).toBe('host.artifact:' + ref!.scope);
  expect(entry.actor).toEqual({ kind: 'human', profileId: 'verified' });
  expect(JSON.stringify(entry)).not.toContain('/private/');
  append.mockRejectedValue(new Error('down'));
  expect((await write({})).status).toBe(200);
  expect(append).toHaveBeenCalledTimes(5);
  const owner = append.mock.calls[2]![0];
  expect(owner.actor).toEqual({ kind: 'unknown' });
  expect(owner.partition).not.toBe(entry.partition);
  expect(await provider.canRead(owner.resource)).toBe(false);
  expect(resolve).toHaveBeenCalledTimes(1);
});
