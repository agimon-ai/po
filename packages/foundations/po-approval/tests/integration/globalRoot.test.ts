import path from 'node:path';

import { PO_APPROVAL_WAIT_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
  PO_SQLITE_CONTRACT,
  type PoServerHostService,
  type PoServerScopeService,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_DB_SCOPED_CONTRACT, PO_DB_READINESS_CONTRACT, PO_DB_STATUS_CONTRACT } from '@agimon-ai/po-db';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { Effect, Exit, Path, Scope } from 'effect';
import { Digest } from 'effect/crypto';
import { describe, expect, it, vi } from 'vitest';

import { createApprovalGlobalRoot, readSessionArtifactBytes } from '../../src/extensions/(backend)/_lib/globalRoot';
import { createApprovalWaits } from '../../src/extensions/(backend)/_lib/waits';
import * as approval from '../../src/services/approvalRoot';
import { APPROVAL_ROOT_CONTRACT } from '../../src/services/approvalRoot/type';
import * as store from '../../src/services/approvalStore';
import { approvalNamespace, database, migrateApproval } from '../support/database';

/** Builds the host root in its own scope over a test po/db and a filesystem without an old queue file. */
async function mount(
  host: Record<string, unknown>,
  level: 'host' | 'workspace' | 'session' = 'host',
  lifetime = Scope.makeUnsafe(),
  overrides: { readonly db?: false; readonly status?: unknown; readonly provide?: () => Promise<never> } = {},
) {
  const db = await createTestPoDb();
  const fs = { readBinaryFile: async () => ({ ok: false, error: { code: 'not_found' } }) };
  const provided = new Map<string, unknown>();
  // What the generation owns: cleanups registered with `own` and every binding, closed in reverse order.
  const owned: (() => void | Promise<void>)[] = [];
  const bound = new Map<string, unknown>([[PO_FS_CONTRACT.name, fs]]);
  bound.set(PO_SQLITE_CONTRACT.name, {});
  bound.set(PO_DB_READINESS_CONTRACT.name, await migrateApproval(db));
  if (overrides.db !== false) bound.set(PO_DB_SCOPED_CONTRACT.name, Promise.resolve(approvalNamespace(db)));
  if (overrides.status !== undefined || overrides.db !== false)
    bound.set(PO_DB_STATUS_CONTRACT.name, overrides.status ?? { status: 'ready' });
  const opened = vi.fn();
  const scope = {
    level,
    owner: { packageName: '@agimon-ai/po-approval' },
    own: (cleanup: () => void | Promise<void>) => owned.push(cleanup),
    resolve: (contract: { name: string }) => bound.get(contract.name),
    follow: (contract: { name: string }, attach: (value: unknown) => (() => void) | void) => {
      const value = bound.get(contract.name);
      if (contract.name === PO_DB_SCOPED_CONTRACT.name && value !== undefined) opened();
      const cleanup = value === undefined ? undefined : attach(value);
      return () => cleanup?.();
    },
    provide: async (contract: { name: string }, value: unknown) => {
      if (overrides.provide) return overrides.provide();
      provided.set(contract.name, value);
      const withdraw = async () => {
        provided.delete(contract.name);
      };
      owned.push(withdraw);
      return withdraw;
    },
  } as unknown as PoServerScopeService;
  const value = await Effect.runPromise(
    Scope.provide(
      createApprovalGlobalRoot.pipe(
        Effect.provide([Digest.layerWebCrypto, Path.layer]),
        Effect.provideService(PO_SERVER_HOST_CONTRACT, {
          scope: level,
          context: host,
        } as unknown as PoServerHostService),
        Effect.provideService(PO_SERVER_SCOPE_CONTRACT, scope),
        Effect.provideService(PoInvocation, { runExit: Effect.runPromiseExit }),
      ),
      lifetime,
    ),
  );
  const dispose = async () => {
    await Effect.runPromise(Scope.close(lifetime, Exit.void));
    for (const cleanup of owned.splice(0).reverse()) await cleanup();
    await db.close();
  };
  return { value: value?.(), dispose, opened, provided, db };
}

/** Records every store the root opens, with a spy on its close. */
function watchStores() {
  const closes: ReturnType<typeof vi.fn>[] = [];
  const real = store.createApprovalStore;
  const spy = vi.spyOn(store, 'createApprovalStore').mockImplementation(async (options) => {
    const opened = await real(options);
    const close = vi.fn(opened.close);
    closes.push(close);
    return Object.assign(opened, { close });
  });
  return { closes, restore: () => spy.mockRestore() };
}

describe('approval global root', () => {
  it('closes the store immediately and only once if construction fails, and reports it', async () => {
    const stores = watchStores();
    const onNotice = vi.fn();
    const create = vi.spyOn(approval, 'createApprovalRoot').mockImplementationOnce(() => {
      throw new Error('init failed');
    });
    try {
      const { value, dispose, provided } = await mount({ homeDirectory: '/home/ann', onNotice });
      expect(value).toBeUndefined();
      expect(provided.size).toBe(0);
      expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('init failed'));
      expect(stores.closes).toHaveLength(1);
      expect(stores.closes[0]).toHaveBeenCalledTimes(1);
      await dispose();
      expect(stores.closes[0]).toHaveBeenCalledTimes(1);
    } finally {
      create.mockRestore();
      stores.restore();
    }
  });

  it('keeps the queue in the approval namespace and reports pending counts and errors to the host', async () => {
    const stores = watchStores();
    const setSessionPendingApprovals = vi.fn();
    const onNotice = vi.fn();
    try {
      const { value, dispose, provided, db } = await mount({
        homeDirectory: '/home/ann',
        environment: {},
        setSessionPendingApprovals,
        onNotice,
      });
      const root = value!;
      expect(provided.get(APPROVAL_ROOT_CONTRACT.name)).toBe(root);
      const waits = provided.get(PO_APPROVAL_WAIT_CONTRACT.name) as Pick<
        Awaited<ReturnType<typeof createApprovalWaits>>,
        'read'
      >;
      const empty = waits.read('s1');
      expect(empty).toMatchObject({ pendingIds: [], blockedTaskIds: [], frozenOperations: [] });
      await root.submit({
        sessionId: 's1',
        toolCallId: 'c1',
        operation: { kind: 'tool', name: 'send' },
        requirement: 'ask',
        description: { title: 'Send' },
      } as never);
      const current = waits.read('s1');
      expect(current?.revision).not.toBe(empty?.revision);
      expect(current?.pendingIds).toHaveLength(1);
      expect(current?.blockedTaskIds).toBeUndefined();
      expect(current?.frozenOperations).toBeUndefined();
      expect(waits.read('s1')).toEqual(current);
      expect(setSessionPendingApprovals).toHaveBeenLastCalledWith('s1', 1, { durableDormancy: false });
      expect(await db.database.get('SELECT count(*) AS n FROM agimon_ai_po_approva_e6c1ec47_requests')).toEqual({
        n: 1,
      });
      const withdraw = vi.spyOn(provided, 'delete');
      const quiesce = vi.spyOn(root, 'quiesce');
      const release = vi.spyOn(root, 'dispose');
      const close = stores.closes[0]!;
      await dispose();
      expect(waits.read('s1')).toBeUndefined();
      expect(withdraw).toHaveBeenCalledBefore(quiesce);
      expect(quiesce).toHaveBeenCalledBefore(release);
      expect(release).toHaveBeenCalledBefore(close);
      expect(close).toHaveBeenCalledTimes(1);
      expect(provided.has(APPROVAL_ROOT_CONTRACT.name)).toBe(false);
      await expect(root.submit({ sessionId: 's1' } as never)).rejects.toThrow('closed');
      expect(onNotice).not.toHaveBeenCalled();
    } finally {
      stores.restore();
    }
  });

  it('closes the store and disposes the queue when binding it fails', async () => {
    const stores = watchStores();
    const onNotice = vi.fn();
    const dispose = vi.spyOn(approval, 'createApprovalRoot');
    try {
      const mounted = await mount({ homeDirectory: '/home/ann', onNotice }, 'host', undefined, {
        provide: () => Promise.reject(new Error('provide failed')),
      });
      expect(mounted.value).toBeUndefined();
      expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('provide failed'));
      expect(stores.closes[0]).toHaveBeenCalledTimes(1);
      await expect(dispose.mock.results[0]!.value.submit({ sessionId: 's1' } as never)).rejects.toThrow('closed');
      await mounted.dispose();
    } finally {
      dispose.mockRestore();
      stores.restore();
    }
  });

  it('does not wait for a namespace or publish a queue on provider readiness alone', async () => {
    const onNotice = vi.fn();
    const root = await mount({ homeDirectory: '/home/ann', onNotice }, 'host', undefined, {
      db: false,
      status: { status: 'ready' },
    });
    expect(root.opened).not.toHaveBeenCalled();
    expect(root.provided.size).toBe(0);
    expect(onNotice).toHaveBeenCalledWith('Approval: the approval queue is unavailable: no scoped database grant');
    await root.dispose();
  });

  it('keeps no queue without po/db, and reports an unavailable po/db instead of waiting', async () => {
    const missing = await mount({ homeDirectory: '/home/ann', onNotice: vi.fn() }, 'host', undefined, { db: false });
    expect(missing.value).toBeUndefined();
    expect(missing.provided.size).toBe(0);
    await missing.dispose();
    const onNotice = vi.fn();
    const unavailable = await mount({ homeDirectory: '/home/ann', onNotice }, 'host', undefined, {
      db: false,
      status: { status: 'unavailable', reason: 'open-failed', error: new Error('disk full') },
    });
    expect(unavailable.value).toBeUndefined();
    expect(onNotice).toHaveBeenCalledWith(
      'Approval: the approval queue is unavailable: po/db unavailable (open-failed): disk full',
    );
    await unavailable.dispose();
  });

  it('keeps no queue on a host without a home directory', async () => {
    const { value, dispose, opened, provided } = await mount({ onNotice: vi.fn() });
    expect(value).toBeUndefined();
    expect(opened).not.toHaveBeenCalled();
    expect(provided.size).toBe(0);
    await dispose();
  });

  it.each(['workspace', 'session'] as const)(
    'returns undefined without opening the database when invoked at %s scope',
    async (level) => {
      const { value, dispose, opened } = await mount(
        {
          homeDirectory: '/home/ann',
          environment: {},
          onNotice: vi.fn(),
        },
        level,
      );
      expect(value).toBeUndefined();
      expect(opened).not.toHaveBeenCalled();
      await dispose();
    },
  );
});

const limit = 2 * 1024 * 1024;
describe.each([
  { platform: 'POSIX', paths: path.posix, agent: '/home/agent' },
  { platform: 'drive', paths: path.win32, agent: 'C:\\home\\agent' },
  { platform: 'UNC', paths: path.win32, agent: '\\\\server\\share\\agent' },
])('$platform artifact containment', ({ paths, agent }) => {
  const root = paths.resolve(agent, 'po-artifacts', 's1');
  function setup(size = 3, sessions?: Parameters<typeof readSessionArtifactBytes>[5]) {
    const reader = {
      info: async () => ({ ok: true, value: { size } }),
      read: vi.fn(async () => ({ ok: true, value: new Uint8Array(size) })),
      close: vi.fn(async () => undefined),
    };
    const canonicalPath = vi.fn(async (value: string) => ({ ok: true, value }));
    const openBinaryReader = vi.fn(async () => ({ ok: true, value: reader }));
    const fs = { canonicalPath, openBinaryReader } as unknown as FileSystem;
    const read = (name: string, session = 's1') => readSessionArtifactBytes(paths, fs, agent, session, name, sessions);
    return { read, canonicalPath, openBinaryReader, reader };
  }

  const custom = paths.resolve(agent, 'repo', '.tmp', 's1');
  const admitted = (directory: string) => ({ sessionId: 's1', environment: { PO_SESSION_ARTIFACT_DIR: directory } });

  it('reads the matching admitted folder and keeps the default for unpinned sessions', async () => {
    const other = { sessionId: 's2', environment: { PO_SESSION_ARTIFACT_DIR: paths.join(agent, 's2') } };
    const { read, canonicalPath } = setup(3, [other, admitted(custom)]);
    expect(await read('reports/proof')).toHaveLength(3);
    expect(canonicalPath.mock.calls.map(([name]) => name)).toEqual([custom, paths.join(custom, 'reports', 'proof')]);
    const legacy = setup(3, [other, { sessionId: 's1' }]);
    expect(await legacy.read('proof')).toHaveLength(3);
    expect(legacy.canonicalPath.mock.calls[0]?.[0]).toBe(root);
  });

  it('never falls back for unknown sessions or malformed pins', async () => {
    for (const sessions of [
      [],
      ...['relative/s1', custom + '-other', custom + '/../s1', custom + '\0'].map((dir) => [admitted(dir)]),
    ]) {
      const { read, canonicalPath } = setup(3, sessions);
      expect(await read('proof')).toBeUndefined();
      expect(canonicalPath).not.toHaveBeenCalled();
    }
  });

  it('rejects canonical escapes from the admitted folder', async () => {
    const { read, canonicalPath, openBinaryReader } = setup(3, [admitted(custom)]);
    canonicalPath
      .mockResolvedValueOnce({ ok: true, value: custom })
      .mockResolvedValueOnce({ ok: true, value: paths.join(root, 'proof') });
    expect(await read('proof')).toBeUndefined();
    expect(openBinaryReader).not.toHaveBeenCalled();
  });

  it('rejects traversal, drive and UNC inputs before filesystem access', async () => {
    const { read, canonicalPath } = setup();
    for (const name of [
      '../secret',
      'a\\..\\b',
      '/abs',
      'C:relative',
      'd:\\absolute',
      '\\\\host\\share',
      '//host/share',
      '\\root',
      'a\0b',
    ]) {
      expect(await read(name)).toBeUndefined();
    }
    expect(await read('proof', '../other')).toBeUndefined();
    expect(canonicalPath).not.toHaveBeenCalled();
  });

  it('refuses symlinks escaping into a sibling with the same prefix', async () => {
    const { read, canonicalPath, openBinaryReader } = setup();
    canonicalPath
      .mockResolvedValueOnce({ ok: true, value: root })
      .mockResolvedValueOnce({ ok: true, value: paths.join(root + '-other', 'proof') });
    expect(await read('proof')).toBeUndefined();
    expect(openBinaryReader).not.toHaveBeenCalled();
  });

  it('treats backslashes as canonical separators only on Windows', async () => {
    const { read, canonicalPath, openBinaryReader } = setup();
    canonicalPath
      .mockResolvedValueOnce({ ok: true, value: root.replaceAll('\\', '/') })
      .mockResolvedValueOnce({ ok: true, value: `${root}\\proof` });
    if (paths === path.win32) {
      expect(await read('proof')).toHaveLength(3);
    } else {
      expect(await read('proof')).toBeUndefined();
      expect(openBinaryReader).not.toHaveBeenCalled();
    }
  });

  it('reads at most 2 MiB from the session root and closes even on failure', async () => {
    const { read, reader, canonicalPath } = setup(limit);
    expect((await read('reports\\proof'))?.length).toBe(limit);
    expect(canonicalPath.mock.calls.map(([name]) => name)).toEqual([root, paths.join(root, 'reports', 'proof')]);
    expect(reader.close).toHaveBeenCalledTimes(1);
    reader.read.mockRejectedValueOnce(new Error('read failed'));
    await expect(read('proof')).rejects.toThrow('read failed');
    expect(reader.close).toHaveBeenCalledTimes(2);
    const large = setup(limit + 1);
    expect(await large.read('proof')).toBeUndefined();
    expect(large.reader.read).not.toHaveBeenCalled();
    expect(large.reader.close).toHaveBeenCalledTimes(1);
  });
});

it('hydrates linked approval waits and fails closed during writes, failed refreshes and removal', async () => {
  const raw = await store.createApprovalStore({ database: await database() });
  const request = {
    sessionId: 's',
    toolCallId: 'c',
    operation: { kind: 'escalation', name: 'approval.escalate' },
    requirement: 'human',
    description: { title: 'Decision', summary: 'Wait' },
    input: { taskId: 3 },
  } as const;
  const first = await raw.insert(request);
  const report = vi.fn();
  const waits = await createApprovalWaits(raw, report);
  const before = waits.read('s');
  expect(before).toMatchObject({
    pendingIds: [first.id],
    blockedTaskIds: ['3'],
    frozenOperations: [{ owner: '@agimon-ai/po-approval', name: 'approval.escalate' }],
  });
  const other = waits.read('other');
  const changing = waits.store.update(first.id, ['pending'], { reason: 'Evidence changed' }, 1);
  expect(waits.read('s')).toBeUndefined();
  await changing;
  expect(waits.read('s')?.revision).not.toBe(before?.revision);
  expect(waits.read('other')).toEqual(other);
  vi.spyOn(raw, 'list').mockRejectedValueOnce(new Error('unavailable'));
  await waits.store.update(first.id, ['pending'], { state: 'withdrawn' }, 2);
  expect(report).toHaveBeenCalledOnce();
  expect(waits.read('s')).toBeUndefined();
  await waits.store.insert({ ...request, input: {} });
  expect(waits.read('s')?.blockedTaskIds).toBeUndefined();
  waits.remove('s');
  expect(waits.read('s')).toBeUndefined();
  await raw.close();
});
