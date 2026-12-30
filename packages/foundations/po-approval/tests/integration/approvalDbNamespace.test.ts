import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_SQLITE_CONTRACT,
  type PoServerHostService,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import {
  PO_DB_SCOPED_CONTRACT,
  PO_DB_READINESS_CONTRACT,
  PO_DB_STATUS_CONTRACT,
  type PoDbHandle,
} from '@agimon-ai/po-db';
import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { Effect, Exit, Path, Scope } from 'effect';
import { Digest } from 'effect/crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import migrations, { models } from '../../generated/migrations';
import {
  createApprovalGlobalDecideMethod,
  createApprovalSnapshotMethod,
} from '../../src/extensions/(backend)/_lib/approval-methods.server';
import { createApprovalGlobalRoot } from '../../src/extensions/(backend)/_lib/globalRoot';
import { APPROVAL_ROOT_CONTRACT, type ApprovalRoot } from '../../src/services/approvalRoot/type';
import { createApprovalStore } from '../../src/services/approvalStore';
import { approvalNamespace, migrateApproval } from '../support/database';

const ok = <T>(value: T) => ({ ok: true as const, value });
const fs = {
  exists: async (path: string) => ok(existsSync(path)),
  createTempDir: async (prefix: string) => ok(await mkdtemp(join(tmpdir(), prefix))),
  joinPath: async (parts: string[]) => ok(join(...parts)),
  readBinaryFile: async (path: string) => ok(new Uint8Array(await readFile(path))),
  writeFile: async (path: string, content: Uint8Array) => ok(await writeFile(path, content)),
  remove: async (path: string) => ok(await rm(path, { recursive: true, force: true })),
};
const sqlite = {
  abiVersion: 1,
  async open(path: string) {
    const handle = await createTestPoDb(path);
    return { ...handle.database, close: () => handle.close() };
  },
};

/** Mounts the host root over `db` with the real filesystem, so the old queue file under `home` is read. */
async function mount(db: PoDbHandle, home: string, options: { late?: boolean; noSqlite?: boolean } = {}) {
  const bound = new Map<unknown, unknown>([
    [PO_FS_CONTRACT, fs],
    [PO_SQLITE_CONTRACT, sqlite],
    [PO_DB_READINESS_CONTRACT, await migrateApproval(db)],
    [PO_DB_SCOPED_CONTRACT, Promise.resolve(approvalNamespace(db))],
    [PO_DB_STATUS_CONTRACT, { status: 'ready' }],
  ]);
  if (options.noSqlite) bound.delete(PO_SQLITE_CONTRACT);
  if (options.late) {
    bound.delete(PO_DB_SCOPED_CONTRACT);
    bound.delete(PO_DB_STATUS_CONTRACT);
  }
  let bind!: () => void;
  let withdraw: (() => void) | void;
  const release = vi.fn();
  const provided = new Map<unknown, unknown>();
  const owned: (() => unknown)[] = [];
  const scope = {
    level: 'host',
    owner: { packageName: '@agimon-ai/po-approval' },
    resolve: (contract: unknown) => provided.get(contract) ?? bound.get(contract),
    follow: (contract: unknown, attach: (value: unknown) => (() => void) | void) => {
      if (contract === PO_DB_SCOPED_CONTRACT) {
        bind = () => {
          withdraw = attach(Promise.resolve(approvalNamespace(db)));
        };
        if (!options.late) bind();
        return () => withdraw?.();
      }
      const value = bound.get(contract);
      const cleanup = value === undefined ? undefined : attach(value);
      return () => cleanup?.();
    },
    own: (cleanup: () => unknown) => void owned.push(cleanup),
    provide: async (contract: unknown, value: unknown) => {
      provided.set(contract, value);
      return () => {
        provided.delete(contract);
        release();
      };
    },
  } as unknown as PoServerScopeService;
  const onNotice = vi.fn();
  const lifetime = Scope.makeUnsafe();
  const root = await Effect.runPromise(
    Scope.provide(
      createApprovalGlobalRoot.pipe(
        Effect.provide([Digest.layerWebCrypto, Path.layer]),
        Effect.provideService(PO_SERVER_HOST_CONTRACT, {
          scope: 'host',
          context: { homeDirectory: home, environment: {}, onNotice },
        } as unknown as PoServerHostService),
        Effect.provideService(PO_SERVER_SCOPE_CONTRACT, scope),
        Effect.provideService(PoInvocation, { runExit: Effect.runPromiseExit }),
      ),
      lifetime,
    ),
  );
  return {
    root: root?.(),
    queue: root,
    bind,
    withdraw: () => withdraw?.(),
    release,
    current: () => provided.get(APPROVAL_ROOT_CONTRACT) as ApprovalRoot | undefined,
    onNotice,
    close: async () => {
      await Effect.runPromise(Scope.close(lifetime, Exit.void));
      await Promise.all(owned.map((cleanup) => cleanup()));
    },
  };
}

let home: string;
let legacy: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'po-approval-import-'));
  legacy = join(home, '.po', 'approval', 'approval.sqlite');
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

describe('approval po/db namespace', () => {
  it('refuses an unmigrated connection without creating tables or closing it', async () => {
    const db = await createTestPoDb();
    try {
      db.admitModels(migrations[0]!.ownerPackage, models.sqlite);
      const close = vi.spyOn(db.connection, 'close');
      await expect(createApprovalStore({ database: approvalNamespace(db) })).rejects.toThrow('no such table');
      expect(close).not.toHaveBeenCalled();
      expect(
        await db.connection.get("SELECT name FROM sqlite_master WHERE name='agimon_ai_po_approva_e6c1ec47_requests'"),
      ).toBeUndefined();
    } finally {
      await db.close();
    }
  });

  it('host methods see only the current queue across late binding and withdrawal', async () => {
    const db = await createTestPoDb();
    const opened = await mount(db, home, { late: true });
    const handler = (method: ReturnType<typeof createApprovalSnapshotMethod>) => {
      let run!: (input: never, caller: object) => unknown;
      method.register({ registerMethod: (_definition: unknown, fn: never) => (run = fn) } as never);
      return (input: never) => run(input, { hostOwner: true });
    };
    const snapshot = handler(createApprovalSnapshotMethod(opened.queue));
    const decide = handler(createApprovalGlobalDecideMethod(opened.queue));
    const deny = (id: string) => decide({ sessionId: 's', id, revision: 1, decision: 'deny' } as never);
    try {
      expect(await deny('missing')).toMatchObject({ ok: false, code: 'unavailable' });
      opened.bind();
      await vi.waitFor(() => expect(opened.current()).toBeDefined());
      const { id } = await opened.current()!.submit({
        sessionId: 's',
        toolCallId: 'fixture',
        operation: { kind: 'tool', name: 'e2e_noop' },
        requirement: 'human',
        description: { title: 'Review marker', summary: 'Fixture only' },
        input: {},
      });
      expect(await snapshot({ offset: 0 } as never)).toMatchObject({ cards: [{ id, state: 'pending' }] });
      expect(await deny(id)).toEqual({ ok: true });
      expect(await opened.current()!.open('s')).toEqual([]);
      opened.withdraw();
      await vi.waitFor(() => expect(opened.current()).toBeUndefined());
      expect(await deny(id)).toMatchObject({ ok: false, code: 'unavailable' });
    } finally {
      await opened.close();
      await db.close();
    }
  });

  it('binds late, withdraws and recovers from failed teardown before rebinding', async () => {
    const db = await createTestPoDb();
    const opened = await mount(db, home, { late: true });
    try {
      expect(opened.root).toBeUndefined();
      opened.bind();
      await vi.waitFor(() => expect(opened.current()).toBeDefined());
      const first = opened.current()!;
      const quiesce = vi.spyOn(first, 'quiesce');
      opened.release.mockImplementationOnce(() => {
        throw new Error('release failed');
      });
      opened.withdraw();
      await vi.waitFor(() => expect(opened.current()).toBeUndefined());
      expect(quiesce).toHaveBeenCalledOnce();
      expect(opened.onNotice).toHaveBeenCalledWith(expect.stringContaining('release failed'));
      await expect(first.open('s')).rejects.toThrow();
      opened.bind();
      await vi.waitFor(() => expect(opened.current()).toBeDefined());
      expect(opened.current()).not.toBe(first);
      await expect(opened.current()!.open('s')).resolves.toEqual([]);
    } finally {
      await opened.close();
      await db.close();
    }
  });

  it.each(['sqlite', 'postgres'])(
    'replays purges and preserves queue semantics on %s',
    async (dialect) => {
      const db = await createTestPoDb(dialect === 'postgres' ? await openPgliteConnection() : ':memory:');
      try {
        const first = await mount(db, home);
        expect(first.root).toBeDefined();
        await first.close();
        await db.notifySessionRemoved('session-a');
        const replayed = await mount(db, home);
        await replayed.close();
        const store = await createApprovalStore({ database: approvalNamespace(db), now: () => 1800000000000 });
        const request = {
          sessionId: 's',
          toolCallId: 'c',
          operation: { kind: 'tool', name: 'send' },
          requirement: 'ask',
          description: { title: 'Send?', summary: '' },
          input: {},
          conflictKey: 'same',
        } as const;
        const a = await store.insert(request, { idempotencyKey: 'k' });
        await expect(store.insert(request)).rejects.toMatchObject({ code: 'approval/conflict' });
        expect(await store.update(a.id, ['pending'], { state: 'withdrawn' }, 2)).toBeUndefined();
        expect(await store.update(a.id, ['pending'], { state: 'withdrawn' }, 1)).toMatchObject({ revision: 2 });
        const b = await store.insert(request, {
          idempotencyKey: 'k',
          originWorkspaceId: 'origin',
          coordinatorWorkspaceId: 'coordinator',
          coordinationRevision: 5000000000,
          delegationAuthorityEpoch: 6000000000,
        });
        expect(await store.findByIdempotencyKey('s', 'k')).toEqual(b);
        expect(await store.findInFlightByIdempotencyKey!('s', 'k')).toEqual(b);
        const grant = {
          approvalId: b.id,
          sessionId: 's',
          owner: 'guard',
          operationKind: 'tool',
          operationName: 'send',
          pin: 'pin',
          expiresAt: 1800000001000,
        } as const;
        await store.mintHookGrant!(grant);
        expect(await store.commitHookGrants!([grant, { ...grant, pin: 'absent' }])).toBe(false);
        expect(await store.commitHookGrants!([grant])).toBe(true);
        expect(await store.commitHookGrants!([grant])).toBe(false);
        await store.close();
        const rebound = await mount(db, home);
        await db.notifySessionRemoved('s');
        expect(await db.connection.all('SELECT id FROM agimon_ai_po_approva_e6c1ec47_requests')).toEqual([]);
        expect(await db.connection.all('SELECT approval_id FROM agimon_ai_po_approva_e6c1ec47_hook_grants')).toEqual(
          [],
        );
        await rebound.close();
      } finally {
        await db.close();
      }
    },
    30000,
  );

  it('starts empty without an old file and removes a purged session rows', async () => {
    const db = await createTestPoDb();
    const opened = await mount(db, home);
    await opened.root!.submit({
      sessionId: 'gone',
      toolCallId: 'c',
      operation: { kind: 'tool', name: 'send' },
      requirement: 'ask',
      description: { title: 'Send?', summary: '' },
    } as never);
    await opened.root!.submit({
      sessionId: 'kept',
      toolCallId: 'c',
      operation: { kind: 'tool', name: 'send' },
      requirement: 'ask',
      description: { title: 'Send?', summary: '' },
    } as never);
    await db.connection.run(
      "INSERT INTO agimon_ai_po_approva_e6c1ec47_hook_grants (approval_id, session_id, owner, operation_kind, operation_name, pin, expires_at, state, created_at) VALUES ('g', 'gone', 'o', 'tool', 'send', 'p', 1, 'minted', 1)",
    );
    await db.notifySessionRemoved('gone');
    expect(await db.connection.all('SELECT session_id FROM agimon_ai_po_approva_e6c1ec47_requests')).toEqual([
      { session_id: 'kept' },
    ]);
    expect(await db.connection.get('SELECT count(*) AS n FROM agimon_ai_po_approva_e6c1ec47_hook_grants')).toEqual({
      n: 0,
    });
    expect(existsSync(legacy)).toBe(false);
    await opened.close();
    await db.close();
  });
});
