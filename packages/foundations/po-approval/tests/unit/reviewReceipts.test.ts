import { openPgliteConnection } from '@agimon-ai/po-db-postgres/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { expect, it, onTestFinished, vi } from 'vitest';

import { createApprovalStore } from '../../src/services/approvalStore';
import { createApprovalRoot } from '../support/approvalRoot';
import { approvalNamespace, database, migrateApproval } from '../support/database';

const binding = {
  version: 1,
  owner: 'test',
  purpose: 'draft',
  targetHash: 'a'.repeat(64),
  contentHash: 'b'.repeat(64),
  reviewDigest: 'c'.repeat(64),
  policyRevision: '1',
} as const;
const request = { binding, description: { title: 'Review', summary: 'Private draft' }, ttlMs: 100 };
const owner = { hostOwner: true, channel: 'web' } as const;
async function setup(connection?: Awaited<ReturnType<typeof database>>) {
  const db = connection ?? (await database());
  const store = await createApprovalStore({ database: db });
  let time = 100;
  const root = createApprovalRoot({ store, now: () => time, onError: vi.fn() });
  onTestFinished(async () => {
    await root.quiesce();
    root.dispose();
  });
  return {
    root,
    store,
    db,
    expire: () => {
      time += 100;
    },
    lookup: () => root.lookupReviewReceipt('s', binding),
    submit: () => root.requestReviewDecision('s', request),
  };
}
it('deduplicates exact decisions, requires a human and cannot mint or spend a grant', async () => {
  const { root, store, db, lookup, submit } = await setup();
  const [{ id }, other] = await Promise.all([submit(), submit()]);
  expect(other.id).toBe(id);
  expect(await lookup()).toEqual({ state: 'pending', approvalId: id });
  for (const context of [
    undefined,
    { channel: 'web' } as const,
    { ...owner, channel: 'voice' } as const,
    { ...owner, recheck: async () => false },
  ])
    await expect(root.decide(id, 1, 'approve', undefined, context)).rejects.toThrow();
  await root.decide(id, 1, 'approve', 'looks good', owner);
  expect(await lookup()).toEqual({ state: 'approved', approvalId: id, expiresAt: 200 });
  expect(await root.lookupReviewReceipt('foreign', binding)).toEqual({ state: 'missing' });
  expect(await store.get(id)).toMatchObject({ state: 'succeeded', input: null, feedback: 'looks good' });
  const key = { sessionId: 's', approvalId: id, owner: 'test', operationName: 'draft', pin: binding.reviewDigest };
  await root.mintHookGrant!({ ...key, operationKind: 'tool', expiresAt: Date.now() + 10000 });
  expect(await store.commitHookGrants!([key])).toBe(false);
  expect(await db.connection.all('SELECT * FROM agimon_ai_po_approva_e6c1ec47_hook_grants')).toEqual([]);
  expect(
    JSON.stringify(await db.connection.all('SELECT * FROM agimon_ai_po_approva_e6c1ec47_review_receipts')),
  ).not.toMatch(/Private draft|looks good/);
  await expect(root.revokeReviewReceipt('s', id, 1, { channel: 'web' })).rejects.toThrow();
  await expect(root.revokeReviewReceipt('s', id, 2, owner)).rejects.toThrow();
  await root.revokeReviewReceipt('s', id, 1, owner);
  expect(await lookup()).toEqual({ state: 'revoked' });
});
it('keeps active denials and replaces only expired receipts', async () => {
  const { root, lookup, submit, expire } = await setup();
  const { id } = await submit();
  await root.decide(id, 1, 'deny', 'revise', owner);
  expect(await lookup()).toEqual({ state: 'denied', approvalId: id, feedback: 'revise' });
  expect(await submit()).toEqual({ id, deduplicated: true });
  expire();
  expect(await lookup()).toEqual({ state: 'expired' });
  const next = await submit();
  expect(next.id).not.toBe(id);
  await root.decide(next.id, 1, 'approve', undefined, owner);
  expect(await lookup()).toMatchObject({ state: 'approved', approvalId: next.id });
});
it('rolls back a failed receipt insert and refuses corrupt bindings', async () => {
  const { root, store, db, lookup, submit } = await setup();
  const { id } = await submit();
  await db.connection.run(
    "CREATE TRIGGER fail_review BEFORE INSERT ON agimon_ai_po_approva_e6c1ec47_review_receipts BEGIN SELECT RAISE(ABORT,'insert failed'); END",
  );
  await expect(root.decide(id, 1, 'approve', undefined, owner)).rejects.toThrow();
  expect(await store.get(id)).toMatchObject({ state: 'pending', revision: 1 });
  await db.connection.run('DROP TRIGGER fail_review');
  await db.connection.run("UPDATE agimon_ai_po_approva_e6c1ec47_requests SET review_binding_json='{' WHERE id=?", id);
  await expect(root.decide(id, 1, 'approve', undefined, owner)).rejects.toThrow();
  expect(await lookup()).toMatchObject({ state: 'unavailable' });
});
it('settles only once against concurrent denial and withdrawal', async () => {
  const { root, store, db, submit } = await setup();
  const { id } = await submit();
  await Promise.allSettled([
    root.decide(id, 1, 'approve', undefined, owner),
    root.decide(id, 1, 'deny', undefined, owner),
    root.withdraw('s', id),
  ]);
  const record = await store.get(id);
  expect(record?.revision).toBe(2);
  expect(await db.connection.all('SELECT * FROM agimon_ai_po_approva_e6c1ec47_review_receipts')).toHaveLength(
    record?.state === 'withdrawn' ? 0 : 1,
  );
});

it('preserves exact card integrity on PostgreSQL after settlement and restart', async () => {
  const postgres = await createTestPoDb(await openPgliteConnection());
  onTestFinished(() => postgres.close());
  await migrateApproval(postgres);
  const { root, db, submit } = await setup(approvalNamespace(postgres));
  const { id } = await submit();
  await root.decide(id, 1, 'approve', undefined, { ...owner, channel: 'phone' });
  const reopened = await createApprovalStore({ database: db });
  expect(await reopened.lookupReviewReceipt('s', binding, 101)).toMatchObject({ state: 'approved' });
  expect(await reopened.lookupReviewReceipt('s', { ...binding, contentHash: 'd'.repeat(64) }, 101)).toMatchObject({
    state: 'unavailable',
  });
  await db.connection.run(
    'UPDATE agimon_ai_po_approva_e6c1ec47_requests SET description_json=? WHERE id=?',
    JSON.stringify({ title: 'altered', summary: 'Private draft' }),
    id,
  );
  expect(await reopened.lookupReviewReceipt('s', binding, 101)).toMatchObject({ state: 'unavailable' });
}, 30_000);

it('requires owner and device checks and refuses changed evidence before settlement', async () => {
  const { root, db, lookup } = await setup();
  const { id } = await root.requestReviewDecision('s', {
    ...request,
    description: { ...request.description, ownerOnly: true, verifyDevice: true },
  });
  await expect(root.decide(id, 1, 'approve', undefined, owner)).rejects.toThrow(/device/);
  await expect(root.decide(id, 1, 'deny', undefined, { channel: 'phone' })).rejects.toThrow(/owner/);
  await db.connection.run(
    'UPDATE agimon_ai_po_approva_e6c1ec47_requests SET description_json=? WHERE id=?',
    JSON.stringify(request.description),
    id,
  );
  await expect(root.decide(id, 1, 'approve', undefined, { ...owner, deviceVerified: true })).rejects.toThrow();
  expect(await lookup()).toMatchObject({ state: 'unavailable' });
});
