import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { Store } from '@tanstack/store';
import { expect, it, vi } from 'vitest';

import {
  bindAssistantDraft,
  canTransferNativeDraft,
  createNativeComposerDrafts,
  type NativeDraftScope,
} from '../src/services/nativeComposerDrafts';

vi.mock(
  '@agimon-ai/po-web-dashboard/core',
  async () => import('../../../core/po-web-dashboard/src/web/stores/composerPersistence'),
);

const scope: NativeDraftScope = {
  accountKey: { userId: 'person', orgId: 'team' },
  hostId: 'host',
  workspaceId: 'space',
  sessionId: 'room',
  destination: 'people_only',
  audienceRevision: 2,
  participationRevision: 3,
};
function store(db: DatabaseSync) {
  return createNativeComposerDrafts(async () => ({
    execAsync: async (sql) => db.exec(sql),
    getFirstAsync: async <T>(sql: string, ...params: string[]) => (db.prepare(sql).get(...params) as T) ?? null,
    runAsync: async (sql, ...params) => db.prepare(sql).run(...params),
  }));
}

it('reloads isolated destinations and verifies the journal digest independently', async () => {
  using db = new DatabaseSync(':memory:');
  const first = store(db);
  await first.save(scope, 'private');
  const row = db.prepare('SELECT value FROM po_composer_drafts').get()!;
  const draft = JSON.parse(String(row.value));
  expect(draft.payloadDigest).toBe(
    createHash('sha256')
      .update(JSON.stringify(['room', draft.clientRequestId, draft.expiresAt, 2, 3, 'people_only', 'private', [], []]))
      .digest('hex'),
  );
  const assistant = { ...scope, destination: 'assistant' as const };
  await first.save(assistant, 'public');
  const relaunched = store(db);
  expect(await relaunched.load(scope)).toBe('private');
  expect(await relaunched.load(assistant)).toBe('public');
  expect(await relaunched.load({ ...scope, audienceRevision: 4 })).toBeUndefined();
  expect(await relaunched.load({ ...scope, participationRevision: 4 })).toBeUndefined();
  expect(await relaunched.load({ ...scope, accountKey: { ...scope.accountKey, userId: 'other' } })).toBeUndefined();
  expect(await relaunched.load({ ...scope, accountKey: { ...scope.accountKey, orgId: null } })).toBeUndefined();
  expect(await relaunched.load(scope)).toBe('private');
  await relaunched.save(assistant, '> quoted');
  expect(await relaunched.load(assistant)).toBeUndefined();
  await Promise.all([relaunched.save(scope, 'late'), relaunched.purge('host')]);
  expect(await store(db).load(scope)).toBeUndefined();
});

it('partitions by route and generation and never restores legacy keys', async () => {
  using db = new DatabaseSync(':memory:');
  const drafts = store(db);
  await drafts.save({ ...scope, partition: 'relay:1' }, 'secret');
  expect(await drafts.load({ ...scope, partition: 'relay:2' })).toBeUndefined();
  expect(await drafts.load(scope)).toBeUndefined();
  expect(await drafts.load({ ...scope, partition: 'relay:1' })).toBe('secret');
  db.prepare('UPDATE po_composer_drafts SET key=?').run(
    JSON.stringify([scope.hostId, scope.workspaceId, scope.sessionId, scope.destination]),
  );
  expect(await drafts.load(scope)).toBeUndefined();
});
it('never restores ambiguous or modified bodies', async () => {
  using db = new DatabaseSync(':memory:');
  const drafts = store(db);
  await drafts.save(scope, 'secret');
  const draft = JSON.parse(String(db.prepare('SELECT value FROM po_composer_drafts').get()!.value));
  for (const value of [
    'bad json',
    'null',
    JSON.stringify({ text: 'legacy' }),
    JSON.stringify({ ...draft, text: 'changed' }),
    JSON.stringify({ ...draft, quotes: [{}] }),
    JSON.stringify({ ...draft, deliveryState: 'quarantined' }),
  ]) {
    db.prepare('UPDATE po_composer_drafts SET value=?').run(value);
    expect(await drafts.load(scope)).toBeUndefined();
  }
});

it('does not transfer protected drafts or quoted text', () => {
  expect(canTransferNativeDraft('plain', false)).toBe(true);
  expect(canTransferNativeDraft('private', true)).toBe(false);
  expect(canTransferNativeDraft('message\n\n> private', false)).toBe(false);
});

it('fences slow restoration against typing, account changes and unmount', async () => {
  for (const action of ['type', 'switch', 'unmount']) {
    const drafts = new Store<Record<string, string>>({});
    let current = true;
    const save = vi.fn(async () => {});
    const stop = bindAssistantDraft(drafts, 'room', scope, () => current, { save, load: async () => 'old' });
    if (action === 'type') drafts.setState(() => ({ room: 'new' }));
    if (action === 'switch') current = false;
    if (action === 'unmount') stop();
    await Promise.resolve();
    expect(drafts.state.room).toBe(action === 'type' ? 'new' : undefined);
    expect(save).toHaveBeenCalledTimes(action === 'type' ? 1 : 0);
    stop();
  }
});

it('does not adopt or hand back the prior actor’s in-memory draft on rebinding', () => {
  const drafts = new Store<Record<string, string>>({ room: 'private' });
  const storage = { save: vi.fn(async () => {}), load: vi.fn(async () => undefined) };
  const first = bindAssistantDraft(drafts, 'room', scope, () => true, storage);
  const next = bindAssistantDraft(
    drafts,
    'room',
    { ...scope, accountKey: { userId: 'new', orgId: null } },
    () => true,
    storage,
  );
  expect(drafts.state.room).toBe('');
  drafts.setState(() => ({ room: 'new text' }));
  expect(storage.save).toHaveBeenCalledTimes(1);
  expect(storage.save).toHaveBeenCalledWith(
    expect.objectContaining({ accountKey: { userId: 'new', orgId: null } }),
    'new text',
  );
  first();
  next();
});
