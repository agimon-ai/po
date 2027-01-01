import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { PoDelegationAuthorityService } from '@agimon-ai/po-core/hubChannel';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createApprovalGlobalEvidenceMethod } from '../../src/extensions/(backend)/_lib/approval-methods.server';
import { createApprovalRoot as createMountedRoot, escalationDetails } from '../../src/services/approvalRoot';
import { createApprovalSession } from '../../src/services/approvalSession';
import { createApprovalStore } from '../../src/services/approvalStore';
import { createApprovalRoot } from '../support/approvalRoot';
import { database } from '../support/database';

function makeAuthority(state: {
  nomineeSessionId: string | undefined;
  epoch: number;
  coordinationRevision: number;
  sessionsReady?: boolean;
}) {
  const nominationListeners = new Set<(coordinatorWorkspaceId: string) => void | Promise<void>>();
  const readyListeners = new Set<() => void>();
  let ready = state.sessionsReady ?? true;
  const service: PoDelegationAuthorityService = {
    withRegistryLock: (fn) => fn(),
    verifyEscalationCaller: (sessionId) => {
      if (sessionId !== state.nomineeSessionId) {
        return { ok: false, reason: 'not_nominated', message: 'Session is not the nominated delegation authority.' };
      }
      return {
        ok: true,
        binding: {
          originWorkspaceId: 'ws-nominee',
          originIncumbentSessionId: sessionId,
          coordinatorWorkspaceId: 'ws-coord',
          delegationAuthorityEpoch: state.epoch,
          coordinationRevision: state.coordinationRevision,
        },
      };
    },
    verifyEscalationBinding: (binding) => {
      if (
        binding.originIncumbentSessionId !== state.nomineeSessionId ||
        binding.delegationAuthorityEpoch !== state.epoch ||
        binding.coordinationRevision !== state.coordinationRevision
      ) {
        return { ok: false, reason: 'epoch_mismatch', message: 'Nomination changed before decision committed.' };
      }
      return { ok: true, binding };
    },
    onNominationChanged: (listener) => {
      nominationListeners.add(listener);
      return () => {
        nominationListeners.delete(listener);
      };
    },
    sessionsReady: () => ready,
    onSessionsReady: (listener) => {
      readyListeners.add(listener);
      return () => {
        readyListeners.delete(listener);
      };
    },
  };
  return {
    service,
    notifyNominationChanged: () => {
      for (const listener of nominationListeners) void listener('ws-coord');
    },
    markReady: () => {
      ready = true;
      for (const listener of readyListeners) listener();
    },
  };
}

describe('TP5 + TP7: nominee-only approval.escalate, dormant-safe pinned evidence, revocation fencing, and startup recovery wakes', () => {
  it('allows only main foreground nominee, deduplicates by idempotencyKey, and refuses child/background/non-nominee with 0 rows', async () => {
    const store = await createApprovalStore({ database: await database(':memory:'), now: () => 1_000 });
    const authority = makeAuthority({ nomineeSessionId: 'nominee-1', epoch: 1, coordinationRevision: 1 });
    const telemetry: { event: string; fields: Record<string, unknown> }[] = [];
    const root = createApprovalRoot({
      store,
      delegationAuthority: authority.service,
      onTelemetry: (event, fields) => telemetry.push({ event, fields: { ...fields } }),
      onError: (err) => {
        throw err;
      },
    });

    const base = {
      proposal: 'Drop legacy billing table',
      target: 'prod-postgres.billing_v1',
      risk: 'Irreversible data loss if backfill missed rows',
      recommendation: 'Proceed after confirming archive checksum',
    };

    await expect(root.escalate({ sessionId: 'other-1', caller: 'main', ...base })).rejects.toThrow(
      'not the nominated delegation authority',
    );
    await expect(root.escalate({ sessionId: 'nominee-1', caller: 'child', ...base })).rejects.toThrow(
      'foreground main-agent run',
    );
    await expect(root.escalate({ sessionId: 'nominee-1', caller: 'main', background: true, ...base })).rejects.toThrow(
      'foreground main-agent run',
    );
    expect(await store.list()).toHaveLength(0);

    const first = await root.escalate({ sessionId: 'nominee-1', caller: 'main', ...base, idempotencyKey: 'key-1' });
    const second = await root.escalate({ sessionId: 'nominee-1', caller: 'main', ...base, idempotencyKey: 'key-1' });
    expect(second).toEqual({ id: first.id, deduplicated: true });
    expect(await store.list()).toHaveLength(1);
    expect(telemetry.some((e) => e.event === 'po_approval.escalation_submitted')).toBe(true);
    // Privacy bound: proposal text never reaches telemetry
    expect(JSON.stringify(telemetry)).not.toContain('Drop legacy billing table');

    root.dispose();
    await store.close();
  });

  it('distinguishes revocation-first vs decision-first and reconciles epoch changes before open() publishes', async () => {
    const store = await createApprovalStore({ database: await database(':memory:'), now: () => 1_000 });
    const state = { nomineeSessionId: 'nominee-1' as string | undefined, epoch: 1, coordinationRevision: 1 };
    const authority = makeAuthority(state);
    const root = createApprovalRoot({
      store,
      delegationAuthority: authority.service,
      onError: (err) => {
        throw err;
      },
    });

    const { id: card1 } = await root.escalate({
      sessionId: 'nominee-1',
      caller: 'main',
      proposal: 'Rotate prod key',
      target: 'kms/prod',
      risk: 'Active sessions must refresh',
      recommendation: 'Approve rotation',
    });

    // Revocation-first: epoch advances (e.g. chart removed & reapproved with same seat/incumbent) before decide
    state.epoch = 2;
    await expect(root.decide(card1, 1, 'approve', 'Looks good', { hostOwner: true })).rejects.toThrow(
      'Nomination changed',
    );
    expect((await store.get(card1))?.state).toBe('cancelled');

    // Decision-first: decision commits before nomination changes, then stands
    const { id: card2 } = await root.escalate({
      sessionId: 'nominee-1',
      caller: 'main',
      proposal: 'Enable feature flag',
      target: 'flags/checkout',
      risk: 'Affects 100% traffic',
      recommendation: 'Approve rollout',
    });
    const decided = await root.decide(card2, 1, 'approve', 'Ship it with monitoring', { hostOwner: true });
    expect(decided.state).toBe('succeeded');
    expect(decided.feedback).toBe('Ship it with monitoring');

    // Nomination cleared afterwards does NOT mutate already-committed decision
    state.nomineeSessionId = undefined;
    authority.notifyNominationChanged();
    await new Promise((r) => setTimeout(r, 10));
    expect((await store.get(card2))?.state).toBe('succeeded');

    root.dispose();
    await store.close();
  });

  it('serves immutable pinned evidence via global method while origin session is dormant and after source overwrite/delete', async () => {
    const store = await createApprovalStore({ database: await database(':memory:'), now: () => 1_000 });
    const authority = makeAuthority({ nomineeSessionId: 'nominee-1', epoch: 1, coordinationRevision: 1 });
    const files = new Map<string, Uint8Array>([['nominee-1:plan.md', new TextEncoder().encode('version-1-bytes')]]);
    const root = createApprovalRoot({
      store,
      delegationAuthority: authority.service,
      readSessionArtifact: async (sessionId, relPath) => files.get(`${sessionId}:${relPath}`),
      onError: (err) => {
        throw err;
      },
    });

    // Fail-closed when artifact cannot be read
    await expect(
      root.escalate({
        sessionId: 'nominee-1',
        caller: 'main',
        proposal: 'Missing artifact',
        target: 'repo',
        risk: 'high',
        recommendation: 'check',
        evidence: { artifacts: [{ path: 'missing.md', label: 'Missing' }] },
      }),
    ).rejects.toThrow('could not be read or pinned');

    // Card 1 pins version-1-bytes
    const { id: id1 } = await root.escalate({
      sessionId: 'nominee-1',
      caller: 'main',
      proposal: 'Card 1',
      target: 'repo',
      risk: 'high',
      recommendation: 'approve 1',
      evidence: { artifacts: [{ path: 'plan.md', label: 'Plan v1' }] },
    });

    // Overwrite same path and create Card 2
    files.set('nominee-1:plan.md', new TextEncoder().encode('version-2-bytes'));
    const { id: id2 } = await root.escalate({
      sessionId: 'nominee-1',
      caller: 'main',
      proposal: 'Card 2',
      target: 'repo',
      risk: 'high',
      recommendation: 'approve 2',
      evidence: { artifacts: [{ path: 'plan.md', label: 'Plan v2' }] },
    });

    // Delete source file completely; nominee-1 is dormant (not attached)
    files.delete('nominee-1:plan.md');

    const method = createApprovalGlobalEvidenceMethod(root);
    let callEvidence!: (
      input: { sessionId: string; approvalId: string; revision: number; pinIndex: number },
      caller: { hostOwner?: boolean },
    ) => Promise<{ ok: boolean; content?: string; encoding?: string }>;
    method.register({
      registerMethod: (_def: unknown, fn: typeof callEvidence) => {
        callEvidence = fn;
        return () => undefined;
      },
    } as never);
    const p1 = await callEvidence(
      { sessionId: 'nominee-1', approvalId: id1, revision: 1, pinIndex: 0 },
      { hostOwner: true },
    );
    const p2 = await callEvidence(
      { sessionId: 'nominee-1', approvalId: id2, revision: 1, pinIndex: 0 },
      { hostOwner: true },
    );
    expect(p1).toMatchObject({ ok: true, content: 'version-1-bytes', encoding: 'utf8' });
    expect(p2).toMatchObject({ ok: true, content: 'version-2-bytes', encoding: 'utf8' });

    // Wrong session, wrong revision, and non-owner are refused
    const wrongSession = await callEvidence(
      { sessionId: 'other-session', approvalId: id1, revision: 1, pinIndex: 0 },
      { hostOwner: true },
    );
    expect(wrongSession.ok).toBe(false);
    const wrongRev = await callEvidence(
      { sessionId: 'nominee-1', approvalId: id1, revision: 99, pinIndex: 0 },
      { hostOwner: true },
    );
    expect(wrongRev.ok).toBe(false);
    const nonOwner = await callEvidence(
      { sessionId: 'nominee-1', approvalId: id1, revision: 1, pinIndex: 0 },
      { hostOwner: false },
    );
    expect(nonOwner.ok).toBe(false);

    root.dispose();
    await store.close();
  });

  it('wakes dormant origin on BOTH approve (+ note) and deny (+ feedback) both live and on startup recovery after sessionsReady, with 0 tool executions', async () => {
    const db = await database(':memory:');
    const store = await createApprovalStore({ database: db, now: () => 1_000 });
    const state = {
      nomineeSessionId: 'nominee-1',
      epoch: 1,
      coordinationRevision: 1,
      sessionsReady: false,
    };
    const authority = makeAuthority(state);
    const revived: string[] = [];
    const sessions = {
      isLive: () => false,
      dormant: () => [{ sessionId: 'nominee-1', name: 'Nominee', workspaceId: 'ws-nominee' }],
      revive: vi.fn(async (id: string) => {
        revived.push(id);
        return 'revived' as const;
      }),
      scopes: () => [],
    };
    const invocation = { runExit: Effect.runPromiseExit };
    const runExit = vi.spyOn(invocation, 'runExit');
    const root = createMountedRoot({
      invocation,
      store,
      delegationAuthority: authority.service,
      sessions,
      onError: (err) => {
        throw err;
      },
    });

    // Gate open() until sessionsReady flips true
    let openResolved = false;
    const openPromise = root.open().then((rows) => {
      openResolved = true;
      return rows;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(openResolved).toBe(false);
    // Mount has not yet admitted plugin invocations during the readiness wait.
    expect(runExit).not.toHaveBeenCalled();
    authority.markReady();
    await openPromise;
    expect(openResolved).toBe(true);

    const { id: approveId } = await root.escalate({
      sessionId: 'nominee-1',
      caller: 'main',
      proposal: 'Approve me',
      target: 't1',
      risk: 'r1',
      recommendation: 'rec1',
    });
    const { id: denyId } = await root.escalate({
      sessionId: 'nominee-1',
      caller: 'main',
      proposal: 'Deny me',
      target: 't2',
      risk: 'r2',
      recommendation: 'rec2',
    });

    await root.decide(approveId, 1, 'approve', 'Approved with note', { hostOwner: true });
    await root.decide(denyId, 1, 'deny', 'Wait for Monday', { hostOwner: true });
    await new Promise((r) => setTimeout(r, 10));
    expect(revived).toEqual(['nominee-1', 'nominee-1']);

    // Attach session and verify both outcomes deliver cleanly with 0 tool executions
    const delivered: string[] = [];
    const runSpy = vi.fn();
    const session = createApprovalSession({
      root,
      sessionId: 'nominee-1',
      session: {
        admitMessage: async (msg) => {
          delivered.push(msg.text);
        },
      },
    });
    session.service.registerExecutor('tool', runSpy);
    session.start();
    await root.drain('nominee-1');
    expect(runSpy).not.toHaveBeenCalled();
    expect(delivered).toHaveLength(2);
    expect(delivered[0]).toContain('Approved with note');
    expect(delivered[1]).toContain('Wait for Monday');

    session.dispose();
    root.dispose();
    await store.close();
  });
});

const escalation = {
  sessionId: 'nominee-1',
  caller: 'main',
  proposal: 'Schedule migration',
  target: 'reporting',
  risk: 'Brief downtime',
  recommendation: 'Use the maintenance window',
} as const;

function escalationRoot(
  store: Awaited<ReturnType<typeof createApprovalStore>>,
  authority?: PoDelegationAuthorityService,
) {
  return createApprovalRoot({
    store,
    delegationAuthority: authority,
    onError: (error) => {
      throw error;
    },
  });
}

describe('approval root escalation fences', () => {
  it('keeps linked decisions separate from an execution gate across restart, evidence revisions and expiry', async ({
    onTestFinished,
  }) => {
    let clock = 1000;
    const now = () => clock;
    const dir = mkdtempSync(path.join(tmpdir(), 'po-approval-escalation-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'approval.sqlite');
    const onError = (error: unknown) => {
      throw error;
    };
    const authority = makeAuthority({ nomineeSessionId: escalation.sessionId, epoch: 1, coordinationRevision: 1 });
    const store = await createApprovalStore({ database: await database(file), now });
    const first = createApprovalRoot({ store, now, onError, delegationAuthority: authority.service });
    const gate = await store.insert({
      sessionId: escalation.sessionId,
      toolCallId: 'gate',
      operation: { kind: 'tool', name: 'deploy' },
      requirement: 'human',
      description: { title: escalation.proposal, summary: escalation.target },
      input: { expiresAt: 1 },
    });
    const link = { taskId: 42, dispatchKey: 'nominee-1:42', dormantSeatWorkspaceId: 'sleeping', expiresAt: 2000 };
    await expect(first.escalate({ ...escalation, ...link, sessionId: 'other' })).rejects.toMatchObject({ status: 403 });
    await expect(first.escalate({ ...escalation, idempotencyKey: 'po-live-grant:test' })).rejects.toMatchObject({
      status: 400,
    });
    const { id } = await first.escalate({ ...escalation, ...link, impact: 'Migration waits' });
    const revised = await first.attachEvidence(escalation.sessionId, { id, note: 'Backup verified' });
    expect(revised.revision).toBe(2);
    const late = await first.escalate({ ...escalation, ...link });
    const racing = await first.escalate({ ...escalation, ...link });
    first.dispose();
    await store.close();
    const reopened = await createApprovalStore({ database: await database(file), now });
    const root = createApprovalRoot({ store: reopened, now, onError, delegationAuthority: authority.service });
    const owner = { hostOwner: true };
    expect(await reopened.get(id)).toMatchObject({
      input: link,
      revision: 2,
      contentDigest: revised.contentDigest,
      description: {
        title: escalation.proposal,
        details: expect.arrayContaining([
          { label: 'Impact', value: 'Migration waits' },
          { label: 'Dormant seat', value: 'sleeping' },
          { label: 'Agent evidence', value: 'Backup verified' },
        ]),
      },
    });
    await expect(root.decide(id, 1, 'approve', undefined, owner)).rejects.toMatchObject({ status: 409 });
    await expect(root.decide(id, 2, 'approve', 'Deploy now', owner)).resolves.toMatchObject({ state: 'succeeded' });
    clock = link.expiresAt;
    expect(await reopened.update(racing.id, ['pending'], { state: 'succeeded' }, 1)).toBeUndefined();
    expect(await reopened.get(racing.id)).toMatchObject({ state: 'cancelled', revision: 2 });
    await expect(root.decide(late.id, 1, 'approve', undefined, owner)).rejects.toThrow();
    expect(await reopened.get(late.id)).toMatchObject({
      state: 'cancelled',
      revision: 2,
      reason: 'Decision deadline expired.',
    });
    expect(await reopened.list({ states: ['pending'] })).toEqual([gate]);
    root.dispose();
    await reopened.close();
  });

  it('refuses unavailable authority, executable fields, unsafe evidence and unavailable pinning without a card', async () => {
    const store = await createApprovalStore({ database: await database(':memory:') });
    const unconfigured = escalationRoot(store);
    const authority = makeAuthority({ nomineeSessionId: 'nominee-1', epoch: 1, coordinationRevision: 1 });
    const root = escalationRoot(store, authority.service);
    try {
      await expect(unconfigured.escalate(escalation)).rejects.toMatchObject({ status: 403 });
      const executable = { ...escalation, command: 'deploy' };
      await expect(root.escalate(executable)).rejects.toThrow('no unknown or executable fields');
      await expect(
        root.escalate({ ...escalation, evidence: { artifacts: [{ path: '../proof.txt', label: 'Proof' }] } }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        root.escalate({ ...escalation, evidence: { artifacts: [{ path: 'proof.txt', label: 'Proof' }] } }),
      ).rejects.toThrow('pinning is unavailable');
      expect(await store.list()).toEqual([]);
      root.dispose();
      await expect(root.escalate(escalation)).rejects.toThrow('Approvals are closed');
    } finally {
      unconfigured.dispose();
      root.dispose();
      await store.close();
    }
  });

  it.each(['originWorkspaceId', 'coordinatorWorkspaceId', 'delegationAuthorityEpoch', 'coordinationRevision'] as const)(
    'cancels an escalation missing %s at startup and at approval time',
    async (field) => {
      const store = await createApprovalStore({ database: await database(':memory:') });
      const authority = makeAuthority({ nomineeSessionId: 'nominee-1', epoch: 1, coordinationRevision: 1 });
      const insertIncomplete = (toolCallId: string) =>
        store.insert(
          {
            sessionId: 'nominee-1',
            toolCallId,
            operation: { kind: 'escalation', name: 'approval.escalate' },
            requirement: 'human',
            description: { title: 'Legacy escalation', summary: 'Verify binding', ownerOnly: true },
            input: undefined,
          },
          {
            originWorkspaceId: 'ws-nominee',
            coordinatorWorkspaceId: 'ws-coord',
            delegationAuthorityEpoch: 1,
            coordinationRevision: 1,
            [field]: undefined,
          },
        );
      const stale = await insertIncomplete('before-open');
      const root = escalationRoot(store, authority.service);
      try {
        expect(await root.open()).toEqual([]);
        expect(await store.get(stale.id)).toMatchObject({
          state: 'cancelled',
          reason: expect.stringContaining('metadata is missing'),
        });
        const late = await insertIncomplete('after-open');
        await expect(
          root.decide(late.id, late.revision, 'approve', undefined, { hostOwner: true }),
        ).rejects.toMatchObject({ status: 409 });
        expect(await store.get(late.id)).toMatchObject({
          state: 'cancelled',
          reason: expect.stringContaining('metadata is missing'),
        });
      } finally {
        root.dispose();
        await store.close();
      }
    },
  );

  it('keeps valid pending escalations at startup and delivers decisions without running a tool', async () => {
    const store = await createApprovalStore({ database: await database(':memory:') });
    const authority = makeAuthority({ nomineeSessionId: 'nominee-1', epoch: 1, coordinationRevision: 1 });
    const first = escalationRoot(store, authority.service);
    await first.open();
    const approved = await first.escalate({
      ...escalation,
      evidence: { note: 'Backups verified', details: [{ label: 'Window', value: 'Sunday' }] },
    });
    const denied = await first.escalate(escalation);
    first.dispose();
    const root = escalationRoot(store, authority.service);
    try {
      const pending = await root.open();
      expect(pending.map(({ id }) => id)).toEqual(expect.arrayContaining([approved.id, denied.id]));
      expect(pending.find(({ id }) => id === approved.id)?.description.details).toEqual(
        expect.arrayContaining([
          { label: 'Agent evidence', value: 'Backups verified' },
          { label: 'Agent evidence: Window', value: 'Sunday' },
        ]),
      );
      const run = vi.fn();
      const deliver = vi.fn();
      root.attach('nominee-1', { signal: new AbortController().signal, ready: () => true, run, deliver });
      const owner = { actor: { kind: 'host' } } as const;
      await expect(root.decide(approved.id, 1, 'approve')).rejects.toMatchObject({ status: 403 });
      await expect(root.decide(approved.id, 1, 'approve', undefined, owner)).resolves.toMatchObject({
        state: 'succeeded',
        decidedBy: 'host:owner',
      });
      await expect(root.decide(denied.id, 1, 'deny', undefined, owner)).resolves.toMatchObject({
        state: 'denied',
        decidedBy: 'host:owner',
      });
      await root.drain('nominee-1');
      expect(run).not.toHaveBeenCalled();
      expect(deliver.mock.calls.map(([, text]) => text)).toEqual(
        expect.arrayContaining([
          expect.stringContaining('No tool was executed automatically'),
          expect.stringContaining('Do not proceed'),
        ]),
      );
    } finally {
      root.dispose();
      await store.close();
    }
  });
});

describe('escalation decision packet rows', () => {
  const base = {
    proposal: 'Rotate prod signing key',
    target: 'auth-service',
    risk: 'Sessions sign out',
    recommendation: 'Rotate tonight',
  };

  it('adds bounded Impact and What was tried rows and pins the content digest', async () => {
    const store = await createApprovalStore({ database: await database(':memory:'), now: () => 1_000 });
    const authority = makeAuthority({ nomineeSessionId: 'nominee-1', epoch: 1, coordinationRevision: 1 });
    const root = createApprovalRoot({
      store,
      delegationAuthority: authority.service,
      onError: (err) => {
        throw err;
      },
    });
    const { id } = await root.escalate({
      sessionId: 'nominee-1',
      caller: 'main',
      ...base,
      impact: 'Logins stay blocked',
      tried: ['Restarted the pod', 'x'.repeat(300)],
    });
    const record = await store.get(id);
    const rows = record?.description.details ?? [];
    expect(rows.slice(0, 3).map((row) => row.label)).toEqual(['Target', 'Risk', 'Recommendation']);
    expect(rows).toContainEqual({ label: 'Impact', value: 'Logins stay blocked' });
    const tried = rows.find((row) => row.label === 'What was tried');
    expect(tried?.value.startsWith('Restarted the pod; ')).toBe(true);
    expect(tried?.value.length).toBe(300);
    expect(record?.contentDigest).toMatch(/^[0-9a-f]{64}$/);
    root.dispose();
    await store.close();
  });

  it('collapses evidence details past the 12-row cap into one Additional evidence row instead of refusing', async () => {
    const store = await createApprovalStore({ database: await database(':memory:'), now: () => 1_000 });
    const authority = makeAuthority({ nomineeSessionId: 'nominee-1', epoch: 1, coordinationRevision: 1 });
    const root = createApprovalRoot({
      store,
      delegationAuthority: authority.service,
      onError: (err) => {
        throw err;
      },
    });
    const details = Array.from({ length: 8 }, (_, index) => ({ label: `Row ${index}`, value: 'v'.repeat(80) }));
    const { id } = await root.escalate({
      sessionId: 'nominee-1',
      caller: 'main',
      ...base,
      impact: 'Logins stay blocked',
      tried: ['Restarted the pod'],
      evidence: { note: 'Checked logs', details },
    });
    const rows = (await store.get(id))?.description.details ?? [];
    expect(rows).toHaveLength(12);
    expect(rows.filter((row) => row.label.startsWith('Agent evidence: Row'))).toHaveLength(5);
    const last = rows.at(-1)!;
    expect(last.label).toBe('Additional evidence');
    expect(last.value.startsWith('Row 5: ')).toBe(true);
    expect(last.value.length).toBeLessThanOrEqual(300);
    root.dispose();
    await store.close();
  });

  it('keeps every evidence row when they fit', () => {
    const rows = escalationDetails({ ...base, evidence: { details: [{ label: 'A', value: 'a' }] } });
    expect(rows.map((row) => row.label)).toEqual(['Target', 'Risk', 'Recommendation', 'Agent evidence: A']);
  });
});
