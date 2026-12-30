import type { AuditStore, AuditEntry, CommittedAuditMutation } from '@agimon-ai/po-core/serverPlugin';
import { expect, it, vi } from 'vitest';

import { auditActor } from '../src/services/auditActor';
import { createAuditTrail } from '../src/services/auditSession';
const resource = { kind: 'workspace.file', path: 'dest' };
const change: CommittedAuditMutation = { resource, action: 'update', producer: 'po-edit' };
function setup() {
  const rows: AuditEntry[] = [];
  const denied = new Set<string>();
  const warn = vi.fn();
  let profileRef = 'initial';
  const store: AuditStore = {
    async append(row) {
      rows.unshift(row);
    },
    async history({ resource, limit, cursor }) {
      const found = rows.filter((row) => row.resource.id === resource.id);
      const start = Number(cursor ?? 0);
      return {
        entries: found.slice(start, start + limit),
        cursor: start + limit < found.length ? String(start + limit) : undefined,
      };
    },
  };
  function session(sessionId: string) {
    const { registry, trail } = createAuditTrail({
      sessionId,
      warn,
      retryDelay: async () => {},
      store: () => store,
      actor: (input) =>
        auditActor(
          input,
          () => ({ kind: 'assistant', sessionId, profileRef }),
          () => ({ resolve: async () => ({ profileId: 'opaque', name: 'private' }) }),
        ),
    });
    registry.register({
      kind: resource.kind,
      canonicalize: async (input) => ({ kind: resource.kind, id: input.path!, scope: 'w' }),
      canRead: async (ref) => !denied.has(ref.id),
    });
    return trail;
  }
  return {
    session,
    denied,
    rows,
    store,
    warn,
    switchProfile: () => {
      profileRef = 'second';
    },
  };
}
it('uses only live-authorized local hints and never falls back to persisted history', async () => {
  const { session, store, denied, rows } = setup();
  const self = session('self');
  await session('peer').recordCommitted(change);
  await self.recordCommitted(change);
  const lookup = vi.spyOn(store, 'history');
  expect(await self.recent!(resource)).toEqual({ entries: [] });
  store.recent = vi.fn(async () => ({ entries: rows }));
  expect((await self.recent!(resource)).entries.map((row) => row.actor)).toMatchObject([{ sessionId: 'peer' }]);
  denied.add('dest');
  expect(await self.recent!(resource)).toEqual({ entries: [] });
  expect(store.recent).toHaveBeenCalledTimes(1);
  expect(lookup).not.toHaveBeenCalled();
  denied.clear();
  expect((await self.history({ resource })).entries).toHaveLength(2);
  expect(lookup).toHaveBeenCalledOnce();
});

it('retains edit-time attribution and reauthorizes each page', async () => {
  const { session, switchProfile, denied } = setup();
  const a = session('a');
  await a.recordCommitted(change);
  switchProfile();
  await a.recordCommitted(change);
  const b = session('b');
  const first = await b.history({ resource, limit: 1 });
  expect(first.entries[0]?.actor).toMatchObject({ profileRef: 'second' });
  expect(first.cursor).toBeTruthy();
  const cursor = first.cursor;
  expect((await b.history({ resource, cursor })).entries[0]?.actor).toMatchObject({
    sessionId: 'a',
    profileRef: 'initial',
  });
  expect((await b.history({ resource: { ...resource, path: 'other' }, cursor })).entries).toEqual([]);
  denied.add('dest');
  expect(await b.history({ resource, cursor })).toEqual({ entries: [] });
});
it('redacts unreadable move lineage and stops at a new lifecycle', async () => {
  const { session, denied } = setup();
  const a = session('a');
  const previousResource = { ...resource, path: 'old' };
  await a.recordCommitted({ ...change, resource: previousResource });
  await a.recordCommitted({ ...change, previousResource, action: 'move' });
  expect((await a.history({ resource })).entries).toHaveLength(2);
  denied.add('old');
  const hidden = await a.history({ resource });
  expect(hidden.entries).toHaveLength(1);
  expect(hidden.entries[0]).not.toHaveProperty('previousResource');
  await a.recordCommitted({ ...change, action: 'create' });
  expect((await a.history({ resource })).entries).toHaveLength(1);
});
it('distinguishes anonymous HTTP, verified principals and system work', async () => {
  const { session, rows } = setup();
  const a = session('a');
  await a.recordCommitted({ ...change, caller: null });
  await a.recordCommitted({
    ...change,
    caller: {
      locality: 'remote',
      deviceId: 'device',
      stepUp: 'verified',
      principal: { issuer: 'issuer', subject: 'private' },
    },
  });
  await a.recordCommitted({ ...change, systemService: 'sync' });
  expect(rows.map((row) => row.actor)).toEqual([
    { kind: 'system', service: 'sync' },
    { kind: 'human', profileId: 'opaque' },
    { kind: 'unknown' },
  ]);
  expect(JSON.stringify(rows)).not.toContain('private');
});
it('rejects temporary and noncanonical paths and retries audit only', async () => {
  const { session, store, warn } = setup();
  const a = session('a');
  const append = vi.spyOn(store, 'append').mockRejectedValue(new Error('offline'));
  for (const path of ['temporary:a', '../outside', '/absolute'])
    await a.recordCommitted({ ...change, resource: { ...resource, path } });
  expect(append).not.toHaveBeenCalled();
  await a.recordCommitted(change);
  expect(append).toHaveBeenCalledTimes(3);
  expect(new Set(append.mock.calls.map(([entry]) => entry.mutationKey)).size).toBe(1);
  expect(warn).toHaveBeenCalledOnce();
  expect((await a.history({ resource })).degraded).toBe(true);
});

it('routes host aliases through the current Personal provider and refuses revoked authority', async () => {
  const { store, rows, warn } = setup();
  const { trail, registry } = createAuditTrail({
    sessionId: 'a',
    warn,
    retryDelay: async () => {},
    store: () => store,
    actor: async () => ({ kind: 'assistant', sessionId: 'a' }),
  });
  const ref = { kind: 'host.artifact', scope: 'personal:opaque', id: 'notes.md' };
  const unregister = registry.register({
    kind: 'space.file',
    canonicalize: async (input) => (input.space === 'personal' && input.id === ref.id ? ref : undefined),
    canRead: async (resource) => resource.scope === ref.scope,
  });
  await trail.recordCommitted({ ...change, resource: { kind: 'file', path: '@artifact:host/notes.md' } });
  expect(rows[0]?.resource).toEqual(ref);
  const query = { resource: { kind: 'space.file', space: 'personal', id: 'notes.md' } };
  expect((await trail.history(query)).entries).toHaveLength(1);
  expect((await trail.history({ resource: ref })).entries).toHaveLength(1);
  unregister();
  expect((await trail.history(query)).entries).toEqual([]);
});

it('combines workspace admission with initial access but rechecks before disclosure', async () => {
  const { store, rows, warn, session } = setup();
  const { registry, trail } = createAuditTrail({
    sessionId: 'self',
    warn,
    retryDelay: async () => {},
    store: () => store,
    actor: async () => ({ kind: 'assistant', sessionId: 'self' }),
  });
  const ref = { kind: resource.kind, scope: 'w', id: 'dest' };
  let allowed = true;
  const resolve = vi.fn(async () => allowed);
  const provider = {
    kind: resource.kind,
    canonicalizationChecksRead: true,
    canonicalize: async () => ((await resolve()) ? ref : undefined),
    canRead: resolve,
  };
  registry.register(provider);
  await trail.recordCommitted(change);
  expect(resolve).toHaveBeenCalledOnce();
  store.recent = vi.fn(async () => ({ entries: rows }));
  expect(await trail.recent!(resource)).toEqual({ entries: [] });
  expect(resolve).toHaveBeenCalledTimes(2);
  await session('peer').recordCommitted(change);
  expect((await trail.history({ resource })).entries).toHaveLength(2);
  expect(resolve).toHaveBeenCalledTimes(4);
  store.recent = vi.fn(async () => {
    allowed = false;
    return { entries: rows };
  });
  expect(await trail.recent!(resource)).toEqual({ entries: [] });
  expect(resolve).toHaveBeenCalledTimes(6);
  expect(await trail.recent!(resource)).toEqual({ entries: [] });
  expect(resolve).toHaveBeenCalledTimes(7);
  expect(store.recent).toHaveBeenCalledOnce();
});
