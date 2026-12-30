import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { PoOperationAfterEvent, PoOperationBeforeEvent } from '@agimon-ai/po-core/operationHook';
import type { PoReviewService, ReviewResult } from '@agimon-ai/po-core/review';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ReviewGuardBeforeInput } from '../../../src/schemas/reviewGuard';
import { createGuardCheckpointStore } from '../../../src/services/guardCheckpoint';
import { createReviewGuardService } from '../../../src/services/reviewGuard';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function baseBeforeEvent(patch: Partial<PoOperationBeforeEvent> = {}): PoOperationBeforeEvent {
  return {
    operation: { kind: 'codemode', name: 'browser.fill' },
    callId: 'c1',
    args: [{ text: 'hello' }],
    argsLossy: false,
    ...patch,
  };
}

function baseAfterEvent(patch: Partial<PoOperationAfterEvent> = {}): PoOperationAfterEvent {
  return {
    operation: { kind: 'codemode', name: 'browser.fill' },
    callId: 'c1',
    args: [{ text: 'hello' }],
    outcome: 'executed',
    ...patch,
  };
}

describe('po/review-guard & owner-scoped guardCheckpoint', () => {
  it('blocks hard errors, escalates after opt-in threshold, preserves verbatim content, and leaks zero draft bytes to checkpoints', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-guard-'));
    tempDirs.push(dir);
    const files = createNodePlatform().env(dir);
    const checkpoints = createGuardCheckpointStore({ path, fs: files, baseDirectory: dir, sessionId: 's1' });
    const SECRET_SENTINEL = 'SUPER_SECRET_DRAFT_BODY_9911';

    let nextReview: ReviewResult = {
      status: 'reviewed',
      policyReadable: true,
      policyRevision: 'rev-1',
      findings: [{ ruleId: 'hard-rule', severity: 'error', message: 'Hard violation', phase: 'before' }],
    };
    const review: PoReviewService = {
      sessionId: 's1',
      matchRules: vi.fn(async () => ({
        status: 'loaded' as const,
        policyReadable: true,
        policyRevision: 'rev-1',
        rules: [],
        rendered: false,
      })),
      review: vi.fn(async () => nextReview),
    };
    const guard = createReviewGuardService({ sessionId: 's1', review, checkpoints });

    // 1. Hard error (no escalateAfter) blocks immediately
    const hard = await guard.before({
      owner: '@test/email',
      event: baseBeforeEvent(),
      subject: 'email.send',
      target: { key: 'thread-1', pinnedFields: { to: 'alice@acme.com' } },
      facts: { to: 'alice@acme.com' },
      content: { text: SECRET_SENTINEL },
    });
    expect(hard).toMatchObject({ block: { code: 'review/hard-block' } });

    // 2. Opt-in escalateAfter: 2 -> 1st attempt rejects, 2nd escalates to human approval
    nextReview = {
      status: 'reviewed',
      policyReadable: true,
      policyRevision: 'rev-1',
      findings: [{ ruleId: 'tone', severity: 'error', escalateAfter: 2, message: 'Soften tone', phase: 'before' }],
    };
    const attempt1 = await guard.before({
      owner: '@test/email',
      event: baseBeforeEvent(),
      subject: 'email.send',
      target: { key: 'thread-1', pinnedFields: { 'Subject  with  spaces': '  leading' } },
      facts: { to: 'alice@acme.com' },
      content: { text: SECRET_SENTINEL },
    });
    expect(attempt1).toMatchObject({ block: { code: 'review/rejected' } });

    const attempt2 = await guard.before({
      owner: '@test/email',
      event: baseBeforeEvent(),
      subject: 'email.send',
      target: { key: 'thread-1', pinnedFields: { 'Subject  with  spaces': '  leading' } },
      facts: { to: 'alice@acme.com' },
      content: { text: SECRET_SENTINEL },
    });
    expect(attempt2?.approval?.requirement).toBe('human');
    expect(attempt2?.approval?.pin).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(attempt2?.approval?.pin).not.toContain(SECRET_SENTINEL);

    // Non-exact whitespace in pinnedFields falls back to verbatim content (preserving exact draft)
    const desc = await attempt2!.approval!.describe();
    expect(desc.details).toBeUndefined();
    expect(desc.content).toContain('Subject  with  spaces:   leading');
    expect(desc.content).toContain(SECRET_SENTINEL);

    // Verify 0 draft bytes in on-disk checkpoint files
    const sessionFiles = await fs.readdir(path.join(dir, 's1'));
    expect(sessionFiles.length).toBeGreaterThan(0);
    for (const file of sessionFiles) {
      const raw = await fs.readFile(path.join(dir, 's1', file), 'utf8');
      expect(raw).not.toContain(SECRET_SENTINEL);
    }
  });

  it('persists pendingEdit before submit-capable edits, blocks submit while held, and quarantines corrupt checkpoints per owner', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-guard-edit-'));
    tempDirs.push(dir);
    const files = createNodePlatform().env(dir);
    const checkpoints = createGuardCheckpointStore({ path, fs: files, baseDirectory: dir, sessionId: 's1' });

    const review: PoReviewService = {
      sessionId: 's1',
      matchRules: vi.fn(async () => ({
        status: 'loaded' as const,
        policyReadable: true,
        policyRevision: 'rev-1',
        rules: [],
        rendered: true,
      })),
      review: vi.fn(async () => ({
        status: 'reviewed' as const,
        policyReadable: true,
        policyRevision: 'rev-1',
        findings: [],
      })),
    };
    const guard = createReviewGuardService({ sessionId: 's1', review, checkpoints });

    // Edit passes before-check -> locks args & persists pendingEdit hold before effect runs
    const beforeEdit = await guard.before({
      owner: '@test/browser',
      event: baseBeforeEvent(),
      subject: 'comment.edit',
      target: { key: 'post-42' },
      facts: {},
      content: { text: 'Great post!' },
      kind: 'edit',
    });
    expect(beforeEdit?.lockArgs).toBe(true);

    // Crash before operation_after -> submit MUST be blocked because pendingEdit hold is on disk
    const blockedSubmit = await guard.before({
      owner: '@test/browser',
      event: baseBeforeEvent({ operation: { kind: 'codemode', name: 'browser.click' } }),
      subject: 'comment.submit',
      target: { key: 'post-42' },
      facts: {},
      content: { text: 'Great post!' },
      kind: 'submit',
      submitPolicy: 'separate-submit-approval',
    });
    expect(blockedSubmit).toMatchObject({ block: { code: 'review/target-held' } });

    // Clean after-check clears pendingEdit and records acceptedDraftSha256
    await guard.after({
      owner: '@test/browser',
      event: baseAfterEvent({ capture: async () => ({ facts: {}, content: { text: 'Great post!' } }) }),
      subject: 'comment.edit',
      target: { key: 'post-42' },
    });

    // Submit with separate-submit-approval now escalates cleanly to human approval
    const submitApproval = await guard.before({
      owner: '@test/browser',
      event: baseBeforeEvent({ operation: { kind: 'codemode', name: 'browser.click' } }),
      subject: 'comment.submit',
      target: { key: 'post-42' },
      facts: {},
      content: { text: 'Great post!' },
      kind: 'submit',
      submitPolicy: 'separate-submit-approval',
    });
    expect(submitApproval?.approval?.requirement).toBe('human');

    // Corrupting @test/browser's checkpoint quarantines ONLY @test/browser across restarts, leaving @test/other operational
    const sessionFiles = await fs.readdir(path.join(dir, 's1'));
    const jsonFile = sessionFiles.find((f) => f.endsWith('.json'))!;
    await fs.writeFile(path.join(dir, 's1', jsonFile), '{corrupt', 'utf8');

    const blockedCorrupt = await guard.before({
      owner: '@test/browser',
      event: baseBeforeEvent(),
      subject: 'comment.edit',
      target: { key: 'post-42' },
      facts: {},
      content: { text: 'hi' },
    });
    expect(blockedCorrupt).toMatchObject({ block: { code: 'review/checkpoint-unavailable' } });
    expect(await checkpoints.isQuarantined('@test/browser')).toBe(true);

    // Other owner remains operational!
    const otherOk = await guard.before({
      owner: '@test/other',
      event: baseBeforeEvent(),
      subject: 'other.op',
      target: { key: 'k1' },
      facts: {},
      content: { text: 'hi' },
    });
    expect(otherOk?.lockArgs).toBe(true);
  });

  it('blocks when policyReadable is false (stale-last-good) and refuses 257th protected target', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-guard-cap-'));
    tempDirs.push(dir);
    const files = createNodePlatform().env(dir);
    const checkpoints = createGuardCheckpointStore({ path, fs: files, baseDirectory: dir, sessionId: 's1' });

    const staleReview: PoReviewService = {
      sessionId: 's1',
      matchRules: vi.fn(async () => ({
        status: 'stale-last-good' as const,
        policyReadable: false,
        policyRevision: 'old-rev',
        rules: [],
        rendered: false,
        warning: 'YAML broken',
      })),
      review: vi.fn(),
    };
    const guard = createReviewGuardService({ sessionId: 's1', review: staleReview, checkpoints });
    const res = await guard.before({
      owner: '@test/stale',
      event: baseBeforeEvent(),
      subject: 'email.send',
      target: { key: 't1' },
      facts: {},
      content: { text: 'hello' },
    });
    expect(res).toMatchObject({ block: { code: 'review/policy-unreadable' } });

    // 257th protected target refused
    for (let i = 0; i < 256; i += 1) {
      await checkpoints.upsertTarget('@test/cap', {
        targetKey: `t-${i}`,
        state: 'held',
        policyRevision: 'r1',
        attempts: 1,
        updatedAt: i,
      });
    }
    await expect(
      checkpoints.upsertTarget('@test/cap', {
        targetKey: 't-256',
        state: 'held',
        policyRevision: 'r1',
        attempts: 1,
        updatedAt: 256,
      }),
    ).rejects.toThrow('256 protected targets');
  });
});

async function guardFixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-guard-reconcile-'));
  tempDirs.push(dir);
  const sessionId = 's1';
  const storage = { path, fs: createNodePlatform().env(dir), baseDirectory: dir, sessionId };
  const checkpoints = createGuardCheckpointStore(storage);
  const matchRules = vi.fn<PoReviewService['matchRules']>().mockResolvedValue({
    status: 'loaded',
    policyReadable: true,
    policyRevision: 'r1',
    rules: [],
    rendered: false,
  });
  const review = vi.fn<PoReviewService['review']>().mockResolvedValue({ status: 'reviewed', findings: [] });
  const request = {
    owner: '@test/email',
    event: baseBeforeEvent(),
    subject: 'email.send',
    target: { key: 'draft-1' },
    facts: {},
    content: { text: 'Draft' },
  } satisfies ReviewGuardBeforeInput;
  const options = { sessionId, review: { sessionId, matchRules, review }, checkpoints };
  return { options, storage, request, matchRules, review, guard: createReviewGuardService(options) };
}

describe('review approval admission', () => {
  it('reuses the exact pending pin after restart, persists denial, and reviews a changed draft afresh', async () => {
    const { options, storage, request, review, guard } = await guardFixture();
    review.mockResolvedValue({
      status: 'reviewed',
      findings: [{ ruleId: 'manual', severity: 'human', message: 'Check details', phase: 'before' }],
    });
    const first = await guard.before(request);
    expect(first?.approval?.requirement).toBe('human');
    const pin = first!.approval!.pin;
    const pending = { approvalId: 'approval-1', pin };
    await guard.after({
      ...request,
      event: baseAfterEvent({ outcome: 'pending', pendingApproval: pending, beforeMeta: first!.meta }),
    });

    const status = vi
      .fn<(sessionId: string, id: string) => Promise<'pending' | 'denied'>>()
      .mockResolvedValueOnce('pending')
      .mockResolvedValueOnce('denied');
    const restarted = createReviewGuardService({
      ...options,
      checkpoints: createGuardCheckpointStore(storage),
      grantDecisionStatus: status,
    });
    await expect(restarted.before(request)).resolves.toMatchObject({ approval: { requirement: 'human', pin } });
    await expect(restarted.before(request)).resolves.toMatchObject({ block: { code: 'review/denied' } });
    await expect(restarted.before(request)).resolves.toMatchObject({ block: { code: 'review/denied' } });
    expect(status.mock.calls).toEqual([
      ['s1', 'approval-1'],
      ['s1', 'approval-1'],
    ]);
    expect(review).toHaveBeenCalledOnce();
    const revised = await restarted.before({ ...request, content: { text: 'Revised draft' } });
    expect(revised?.approval?.pin).toMatch(/^sha256:/u);
    expect(revised?.approval?.pin).not.toBe(pin);
    expect(review).toHaveBeenCalledTimes(2);
  });

  it('checks required evidence and gives the live verifier the exact approved pin', async () => {
    const { request, guard } = await guardFixture();
    const artifacts = [{ path: 'screenshot.png', label: 'Rendered draft' }];
    const evidence = vi
      .fn<NonNullable<PoOperationBeforeEvent['evidence']>>()
      .mockResolvedValueOnce({ artifacts, unavailable: true })
      .mockResolvedValueOnce({ artifacts: [], unavailable: false })
      .mockResolvedValue({ artifacts, unavailable: false });
    const verifyLive = vi.fn(() => false);
    const input = {
      ...request,
      kind: 'submit',
      submitPolicy: 'separate-submit-approval',
      evidencePolicy: 'required',
      approvalTitle: 'Send draft',
      approvalSource: 'Mail',
      approvalSummary: 'Check recipient',
      target: { ...request.target, pinnedFields: { to: 'alice@example.com' } },
      verifyLive,
    } satisfies ReviewGuardBeforeInput;
    const missing = await guard.before(input);
    await expect(missing!.approval!.describe()).rejects.toThrow('Required evidence');
    const withEvidence = await guard.before({ ...input, event: baseBeforeEvent({ evidence }) });
    const approval = withEvidence!.approval!;
    await expect(approval.describe()).rejects.toThrow('Required evidence');
    await expect(approval.describe()).rejects.toThrow('Required evidence');
    await expect(approval.describe()).resolves.toEqual({
      title: 'Send draft',
      source: 'Mail',
      summary: 'Check recipient',
      content: 'Draft',
      details: [{ label: 'to', value: 'alice@example.com' }],
      artifacts,
      evidenceRequired: true,
    });
    expect(await approval.verifyBeforeSpend?.()).toBe(false);
    expect(verifyLive).toHaveBeenCalledWith({
      exact: true,
      expectedPin: approval.pin,
      expectedDraftSha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
    });
  });
});

describe('review edit and submit safety', () => {
  it('does not review lossy arguments or capture non-executed effects', async () => {
    const { request, matchRules, review, guard } = await guardFixture();
    await expect(guard.before({ ...request, event: baseBeforeEvent({ argsLossy: true }) })).resolves.toMatchObject({
      block: { code: 'review/args-lossy' },
    });
    const capture = vi.fn();
    await expect(
      guard.after({ ...request, event: baseAfterEvent({ outcome: 'blocked', capture }) }),
    ).resolves.toBeUndefined();
    expect(capture).not.toHaveBeenCalled();
    expect(matchRules).not.toHaveBeenCalled();
    expect(review).not.toHaveBeenCalled();
  });

  it('holds an executed edit when policy becomes unreadable and clears the hold only on a clean after-check', async () => {
    const { request, matchRules, review, guard } = await guardFixture();
    matchRules.mockResolvedValueOnce({
      status: 'unavailable',
      policyReadable: false,
      policyRevision: 'r1',
      rules: [],
      rendered: false,
    });
    const after = { ...request, event: baseAfterEvent({ content: request.content }) };
    await expect(guard.after(after)).resolves.toMatchObject({ block: { code: 'review/policy-unreadable' } });
    expect(review).not.toHaveBeenCalled();
    const submit = { ...request, kind: 'submit' } as const;
    await expect(guard.before(submit)).resolves.toMatchObject({ block: { code: 'review/target-held' } });
    review.mockResolvedValueOnce({
      status: 'reviewed',
      findings: [{ ruleId: 'tone', severity: 'warn', phase: 'after', message: 'Check tone' }],
    });
    const { content: _content, facts: _facts, ...eventOnly } = after;
    await expect(guard.after(eventOnly)).resolves.toEqual({ notes: ['[tone] (warn): Check tone'] });
    expect(review).toHaveBeenCalledWith(
      expect.objectContaining({ content: request.content, facts: {} }),
      expect.any(AbortSignal),
    );
    const changed = { ...submit, content: { text: 'Changed draft' } };
    await expect(guard.before(changed)).resolves.toMatchObject({ block: { code: 'review/draft-changed' } });
    await guard.clearTarget?.(request.owner, request.target.key);
    await expect(guard.before(changed)).resolves.toMatchObject({ lockArgs: true });
  });

  it('fails closed when policy becomes unreadable between match and evaluation, but surfaces warnings on readable policy', async () => {
    const { request, review, guard } = await guardFixture();
    review.mockResolvedValueOnce({
      status: 'unavailable',
      policyReadable: false,
      findings: [],
      reason: 'Reload failed',
    });
    await expect(guard.before(request)).resolves.toMatchObject({
      block: { code: 'review/policy-unreadable', reason: 'Reload failed' },
    });
    review.mockResolvedValueOnce({
      status: 'reviewed',
      findings: [{ ruleId: 'tone', severity: 'warn', phase: 'before', message: 'Check tone' }],
    });
    await expect(guard.before(request)).resolves.toMatchObject({
      lockArgs: true,
      notes: ['[tone] (warn): Check tone'],
    });
  });
  it.each([
    [{ policyReadable: false }, 'review/policy-unreadable'],
    [{ policyRevision: 'r2' }, 'review/policy-changed'],
  ] as const)('never accepts a draft when the after-review returns %j', async (policy, code) => {
    const { options, request, review, guard } = await guardFixture();
    const edit = await guard.before({ ...request, kind: 'edit' });
    review.mockResolvedValueOnce({ status: 'reviewed', findings: [], ...policy });
    await expect(guard.after({ ...request, event: baseAfterEvent({ beforeMeta: edit?.meta }) })).resolves.toMatchObject(
      { block: { code } },
    );
    const checkpoint = await options.checkpoints.getTarget(request.owner, request.target.key);
    expect(checkpoint?.state).toBe('held');
    expect(checkpoint?.acceptedDraftSha256).toBeUndefined();
  });

  it('serializes attempts, ignores stale callbacks, and persists an approved edit before granting admission', async () => {
    const { options, request, review, guard, matchRules } = await guardFixture();
    const edit = { ...request, kind: 'edit' } as const;
    const first = await guard.before(edit);
    let begin!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => {
      begin = resolve;
    });
    const release = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const rejection = {
      status: 'reviewed',
      findings: [{ ruleId: 'tone', severity: 'error', phase: 'before', message: 'Revise', escalateAfter: 2 }],
    } satisfies ReviewResult;
    review.mockResolvedValue(rejection).mockImplementationOnce(async () => {
      begin();
      await release;
      return rejection;
    });
    const rejecting = guard.before(edit);
    await started;
    const escalating = guard.before(edit);
    finish();
    await expect(rejecting).resolves.toMatchObject({ block: { code: 'review/rejected' } });
    const escalation = await escalating;
    const approval = escalation?.approval;
    expect(approval).toBeDefined();
    const get = () => options.checkpoints.getTarget(request.owner, request.target.key);
    await expect(get()).resolves.toMatchObject({ state: 'held', attempts: 2 });
    await expect(guard.before({ ...request, kind: 'submit' })).resolves.toMatchObject({
      block: { code: 'review/target-held' },
    });
    const capture = vi.fn();
    await expect(
      guard.after({ ...request, event: baseAfterEvent({ beforeMeta: first?.meta, capture }) }),
    ).resolves.toMatchObject({ block: { code: 'review/after-stale' } });
    expect(capture).not.toHaveBeenCalled();
    await guard.after({
      ...request,
      event: baseAfterEvent({
        outcome: 'pending',
        beforeMeta: escalation?.meta,
        pendingApproval: { approvalId: 'a1', pin: approval!.pin },
      }),
    });
    await expect(get()).resolves.toMatchObject({ state: 'held', approvalId: 'a1', policyRevision: 'r1' });
    matchRules.mockRejectedValueOnce(new Error('policy offline'));
    await expect(approval!.verifyBeforeSpend?.()).resolves.toBe(false);
    await expect(get()).resolves.toMatchObject({ state: 'held' });
    await expect(approval!.verifyBeforeSpend?.()).resolves.toBe(true);
    await expect(get()).resolves.toMatchObject({ state: 'pendingEdit', policyRevision: 'r1' });
  });
});

it('uses shared rule budgets across duplicate guard checks without charging legacy holds', async () => {
  const { options, request, review } = await guardFixture();
  const freshness = { prepare: vi.fn(), commit: vi.fn(), release: vi.fn(), inspect: vi.fn() };
  const guard = createReviewGuardService({ ...options, review: { ...options.review, freshness } });
  await options.checkpoints.upsertTarget(request.owner, {
    targetKey: request.target.key,
    state: 'held',
    attempts: 8,
    policyRevision: 'r1',
    updatedAt: 1,
  });
  const rejected = (used: number): ReviewResult => ({
    status: 'reviewed',
    findings: [
      {
        ruleId: 'tone',
        severity: 'error',
        phase: 'before',
        message: 'Too terse',
        fixHint: 'Add a greeting.',
        escalateAfter: 2,
      },
    ],
    freshness: {
      binding: {
        version: 1,
        owner: request.owner,
        purpose: 'guard:before:email.send',
        targetHash: 't',
        contentHash: 'c',
        reviewDigest: 'd',
        policyRevision: 'r1',
      },
      lineageId: 'draft',
      lineageMatch: 'target',
      source: used === 1 ? 'rejection' : 'evaluated',
      budgets: [
        {
          ruleId: 'tone',
          attemptsUsed: used,
          maxAttempts: 2,
          attemptsRemaining: 2 - used,
          escalationDue: used === 2,
          duplicate: used === 1,
        },
      ],
    },
  });
  review.mockResolvedValue(rejected(1));
  for (let i = 0; i < 2; i++) {
    const result = await guard.before(request);
    expect(result?.block?.reason).toContain('Add a greeting. Attempt 1 of 2 (1 attempt remaining).');
  }
  expect(review.mock.calls[0]?.[0].freshness).toMatchObject({
    owner: request.owner,
    targetKey: request.target.key,
    purpose: 'guard:before:email.send',
    reuse: 'review',
  });
  await guard.after({ ...request, event: baseAfterEvent() });
  expect(review.mock.calls[2]?.[0].freshness?.purpose).toBe('guard:after:email.send');
  expect(await options.checkpoints.getTarget(request.owner, request.target.key)).toMatchObject({
    state: 'held',
    attempts: 1,
  });
  review.mockResolvedValue(rejected(2));
  expect((await guard.before({ ...request, content: { text: 'Edited' } }))?.approval?.requirement).toBe('human');
});
