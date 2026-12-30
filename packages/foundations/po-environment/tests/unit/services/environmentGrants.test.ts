import type { PoApprovalService, PoApprovalGrantDecisionStatus } from '@agimon-ai/po-core/approval';
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';

import { createEnvironmentGrants } from '../../../src/services/environmentGrants';
import { createEnvironmentStore, type EnvironmentStore } from '../../../src/services/environmentStore';
import { environmentNamespace } from '../../support/database';
import { environmentDatabase } from '../../support/database';
let db: Awaited<ReturnType<typeof environmentDatabase>>;
let store: EnvironmentStore;
let now: number;
const binding = {
  hostId: 'host',
  workspaceId: 'workspace',
  sessionId: 'session',
  caller: 'reports',
  generation: 1,
  targetId: 'work',
  sourceId: 'default',
  holderId: 'device',
  namespace: 'test',
  key: 'server',
  purpose: 'publish',
  destination: 'https://example.invalid',
  expiresAt: 5000,
};
function fixture() {
  const receipts = new Map<string, string>();
  let decision: PoApprovalGrantDecisionStatus = 'pending';
  const submit = vi.fn<PoApprovalService['submit']>(async (req) => {
    const pin = JSON.stringify(req.input);
    const id = receipts.get(pin) ?? 'approval-' + receipts.size;
    receipts.set(pin, id);
    return { id };
  });
  const approval: PoApprovalService = {
    submit,
    registerExecutor: () => () => {},
    grantDecisionStatus: async () => decision,
    commitHookGrants: async () => {
      decision = 'spent';
      return true;
    },
  };
  const grants = () => createEnvironmentGrants(store, () => now);
  return {
    approval,
    receipts,
    submit,
    grants,
    decide(status: PoApprovalGrantDecisionStatus) {
      decision = status;
    },
    approve: (b = binding) => grants().approve(b, approval, () => {}),
  };
}
beforeEach(async () => {
  now = 1000;
  db = await environmentDatabase();
  store = createEnvironmentStore({
    now: () => new Date(now),
    db: () => environmentNamespace(db),
    randomId: () => 'work',
    verifyUnused: async () => true,
  });
  await store.createProfile({ key: 'work', label: 'Work', expectedRevision: 1 });
});
afterEach(async () => db.close());
describe('environment grant persistence', () => {
  it('deduplicates simultaneous requests, resumes only after mint and revokes immediately across instances', async () => {
    const f = fixture();
    const [pending, other] = await Promise.all([f.approve(), f.approve()]);
    expect(other.requestId).toBe(pending.requestId);
    expect(f.receipts.size).toBe(1);
    expect(f.submit.mock.calls[0]![0]).toMatchObject({ requirement: 'human', description: { ownerOnly: true } });
    expect(await f.grants().find(binding)).toEqual(pending);
    await expect(store.deleteProfile('work', 2)).rejects.toThrow();
    await expect(f.grants().assertActive(binding)).rejects.toThrow();
    f.decide('minted');
    const active = await f.approve();
    expect(await f.grants().list('host')).toEqual([active]);
    expect(await f.grants().list('other')).toEqual([]);
    await f.grants().assertActive(binding);
    for (const [name, value] of Object.entries(binding))
      await expect(
        f.grants().assertActive({ ...binding, [name]: typeof value === 'string' ? value + 'x' : value + 1 }),
      ).rejects.toThrow();
    await expect(f.grants().revoke(active.requestId, pending.revision, 'host')).rejects.toThrow();
    await expect(f.grants().revoke(active.requestId, active.revision, 'other')).rejects.toThrow();
    await f.grants().revoke(active.requestId, active.revision, 'host');
    await expect(f.grants().assertActive(binding)).rejects.toThrow();
    expect((await f.approve()).state).toBe('revoked');
  });
  it('closes a reservation after interruption between hook spend and activation', async () => {
    const f = fixture();
    const pending = await f.approve();
    f.decide('minted');
    f.approval.commitHookGrants = async () => {
      f.decide('spent');
      throw new Error('interrupted');
    };
    await expect(f.approve()).rejects.toThrow('interrupted');
    const closed = { ...pending, revision: pending.revision + 1, state: 'revoked' };
    expect(await Promise.all([f.approve(), f.approve()])).toEqual([closed, closed]);
    expect(await f.grants().list('host')).toEqual([]);
    await expect(f.grants().assertActive(binding)).rejects.toThrow();
    f.decide('pending');
    expect(await f.approve()).toEqual(closed);
    const fresh = await f.approve({ ...binding, expiresAt: binding.expiresAt + 1 });
    expect(fresh.state).toBe('pending');
    expect(fresh.requestId).not.toBe(pending.requestId);
  });
  it('closes a minted reservation when the hook is no longer available', async () => {
    const f = fixture();
    await f.approve();
    f.decide('minted');
    f.approval.commitHookGrants = async () => false;
    expect((await f.approve()).state).toBe('revoked');
    await expect(f.grants().assertActive(binding)).rejects.toThrow();
  });
  it('preserves a concurrent activation when a stale minted retry loses the spend', async () => {
    const f = fixture();
    await f.approve();
    f.decide('minted');
    const spend = f.approval.commitHookGrants!;
    f.approval.commitHookGrants = async () => {
      f.approval.commitHookGrants = spend;
      expect((await f.approve()).state).toBe('active');
      return false;
    };
    expect((await f.approve()).state).toBe('active');
    await f.grants().assertActive(binding);
  });
  it('keeps refusal terminal and isolates concurrent purposes for the same server', async () => {
    const f = fixture();
    const other = { ...binding, purpose: 'read' };
    await Promise.all([f.approve(), f.approve(other)]);
    expect(f.receipts.size).toBe(2);
    f.decide('denied');
    expect((await f.approve()).state).toBe('denied');
    f.decide('minted');
    expect((await f.approve()).state).toBe('denied');
    await f.approve(other);
    await f.grants().assertActive(other);
    await expect(f.grants().assertActive(binding)).rejects.toThrow();
    now = binding.expiresAt;
    await expect(f.grants().assertActive(other)).rejects.toThrow('expired');
    expect(await f.grants().list('host')).toEqual([]);
  });
  it('never reactivates a revoked pending request on a late owner decision', async () => {
    const f = fixture();
    const request = await f.approve();
    await f.grants().revoke(request.requestId, request.revision, request.hostId);
    f.decide('minted');
    expect((await f.approve()).state).toBe('revoked');
    await expect(f.grants().assertActive(binding)).rejects.toThrow();
    expect(f.submit).toHaveBeenCalledTimes(1);
  });
  it('refuses a pending approval after the session changes', async () => {
    const f = fixture();
    await f.approve();
    f.decide('minted');
    await store.setSession('session', 'work', 1);
    await expect(f.approve()).rejects.toThrow('session changed');
  });
});
