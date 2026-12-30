import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type {
  ReviewPreparation,
  ReviewResult,
  ReviewFreshnessOptions,
  ReviewReceiptStatus,
} from '@agimon-ai/po-core/review';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { beforeEach, expect, it } from 'vitest';

import { createReviewFreshnessService } from '../../../src/services/reviewFreshness';

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-review-freshness-'));
  return () => fs.rm(dir, { recursive: true, force: true });
});
const mount = (extra: Partial<Parameters<typeof createReviewFreshnessService>[0]> = {}) =>
  createReviewFreshnessService({
    path,
    fs: createNodePlatform().env(dir),
    baseDirectory: dir,
    sessionId: 'session',
    ...extra,
  });
const draft = (text: string, opts: Partial<ReviewFreshnessOptions> = {}): ReviewPreparation => ({
  request: {
    subject: 'note',
    phase: 'before',
    facts: {},
    content: { text },
    freshness: { owner: 'editor', purpose: 'submit', targetKey: 'private-target', reuse: 'review', ...opts },
  },
  policyRevision: 'one',
  configuration: {},
  reusable: true,
  rules: [
    { id: 'a', source: 'inline', severity: 'error', phase: 'before', prose: 'Fix A', escalateAfter: 3 },
    { id: 'b', source: 'inline', severity: 'error', phase: 'before', prose: 'Fix B' },
  ],
});
const pass: ReviewResult = { status: 'reviewed', findings: [] };
const reject = (...ids: string[]): ReviewResult => ({
  status: 'reviewed',
  findings: ids.map((ruleId) => ({
    ruleId,
    message: 'private finding',
    fixHint: 'specific fix',
    severity: 'error',
    phase: 'before',
  })),
});
async function reserve(service: ReturnType<typeof mount>, input: ReviewPreparation) {
  const prepared = await service.prepare(input);
  if (prepared.state !== 'reserved') throw new Error('Expected reservation.');
  return prepared.token;
}

it('coalesces evaluations, charges distinct errors once per rule, and resets only passed streaks', async () => {
  const service = mount();
  const first = draft('private text');
  const token = await reserve(service, first);
  const joined = service.prepare(first);
  const result = await service.commit(token, reject('a', 'a', 'b'));
  expect(result.freshness?.feedback).toContain('specific fix Attempt 1 of 3');
  expect(await joined).toMatchObject({
    state: 'hit',
    result: {
      freshness: { source: 'rejection', budgets: [{ attemptsUsed: 1, duplicate: true }, { attemptsUsed: 1 }] },
    },
  });
  const disk = await fs.readFile(path.join(dir, 'session.json'), 'utf8');
  expect(disk).not.toMatch(/private|specific fix/);
  const restart = mount();
  const run = async (text: string, result: ReviewResult) =>
    (await restart.commit(await reserve(restart, draft(text)), result)).freshness?.budgets;
  expect(await run('private text', reject('a', 'b'))).toMatchObject([
    { attemptsUsed: 1, duplicate: true },
    { attemptsUsed: 1 },
  ]);
  expect(await run('second', reject('a'))).toMatchObject([{ attemptsRemaining: 1 }, { attemptsUsed: 0 }]);
  expect(await run('timeout', { status: 'unavailable', findings: [] })).toMatchObject([
    { attemptsUsed: 2 },
    { attemptsUsed: 0 },
  ]);
  expect(await run('third', reject('a'))).toMatchObject([
    { attemptsRemaining: 0, escalationDue: true },
    { attemptsUsed: 0 },
  ]);
  expect(await run('good', pass)).toMatchObject([{ attemptsUsed: 0 }, { attemptsUsed: 0 }]);
  expect(await mount().prepare(draft('good'))).toMatchObject({
    state: 'hit',
    result: { freshness: { source: 'review' } },
  });
});

it('fences abandoned leases, newer revisions and interrupted writes', async () => {
  let clock = 1;
  const options = { now: () => clock, leaseMs: 10 };
  const service = mount(options);
  const input = draft('first');
  const token = await reserve(service, input);
  clock = 12;
  const restart = mount(options);
  const next = await reserve(restart, input);
  await expect(service.commit(token, pass)).rejects.toThrow(/superseded/);
  const newest = await reserve(restart, draft('second'));
  await expect(restart.commit(next, pass)).rejects.toThrow(/superseded/);
  await restart.release(newest);
  await fs.writeFile(path.join(dir, 'session.json.tmp'), '{');
  expect(await mount().prepare(input)).toMatchObject({ state: 'reserved' });
});

it.each(['{', '{"version":2}'])('never silently resets a damaged ledger: %s', async (text) => {
  const file = path.join(dir, 'session.json');
  await fs.writeFile(file, text);
  for (let i = 0; i < 2; i++) await expect(mount().prepare(draft('draft'))).rejects.toThrow(/corrupt/);
  expect(await fs.readFile(file + '.corrupt', 'utf8')).toBe(text);
});

it('enforces human gates on commit and reuse, and never accepts expired or dynamic evidence', async () => {
  const required = draft('draft', { humanApproval: 'required', reuse: 'review-or-approval' });
  const service = mount();
  const result = await service.commit(await reserve(service, required), pass);
  expect(result.findings).toMatchObject([{ severity: 'error' }]);
  let decision: ReviewReceiptStatus = { state: 'pending', approvalId: 'p' };
  const other = mount({ lookupReviewReceipt: async () => decision });
  expect(await other.prepare(required)).toMatchObject({ state: 'hit', result: { findings: [{ severity: 'error' }] } });
  decision = { state: 'denied', approvalId: 'p', feedback: 'no' };
  expect(await other.prepare(required)).toMatchObject({ state: 'hit', result: { findings: [{ message: 'no' }] } });
  decision = { state: 'approved', approvalId: 'p', expiresAt: 1 };
  expect(await other.prepare(required)).toMatchObject({ state: 'hit', result: { findings: [{ severity: 'error' }] } });
  decision = { state: 'approved', approvalId: 'p', expiresAt: Date.now() + 60000 };
  expect(await other.prepare(required)).toMatchObject({
    state: 'hit',
    result: { findings: [], freshness: { source: 'approval' } },
  });
  expect(await other.prepare({ ...required, reusable: false })).toMatchObject({ state: 'reserved' });
});

it('only links unresolved edits in scope and never reuses a receipt through similarity', async () => {
  const text = Array.from({ length: 80 }, (_, i) => 'word' + i).join(' ');
  const opts = { targetKey: undefined, similarityFallback: true };
  const service = mount();
  const result = await service.commit(await reserve(service, draft(text, opts)), reject('a'));
  const edit = draft(text.toUpperCase(), { ...opts, reuse: 'review-or-approval' });
  expect(await mount({ sessionId: 'other' }).inspect(edit)).toBeUndefined();
  expect(await service.inspect(draft(text.toUpperCase(), { ...opts, owner: 'other' }))).toBeUndefined();
  expect(await service.inspect(draft(text.toUpperCase(), { ...opts, targetKey: 'other' }))).toBeUndefined();
  await expect(
    service.prepare(draft(text, { lineageId: result.freshness?.lineageId, targetKey: 'other' })),
  ).rejects.toThrow(/predecessor/);
  const other = mount({
    lookupReviewReceipt: async () => ({ state: 'approved', approvalId: 'p', expiresAt: Date.now() + 60000 }),
  });
  const second = await other.commit(await reserve(other, edit), reject('a'));
  expect(second.freshness).toMatchObject({
    source: 'evaluated',
    lineageMatch: 'similarity',
    budgets: [{ attemptsUsed: 2 }, { attemptsUsed: 0 }],
  });
});

it('does not drop warning details on restart or reuse dynamic results', async () => {
  const first = mount();
  const input = draft('warning');
  await first.commit(await reserve(first, input), {
    status: 'reviewed',
    findings: [{ ruleId: 'warn', phase: 'before', severity: 'warn', message: 'warning' }],
  });
  const next = mount();
  const token = await reserve(next, input);
  await next.release(token);
  const dynamic = { ...input, reusable: false };
  const waiting = await reserve(next, dynamic);
  const pending = next.prepare(dynamic);
  await next.commit(waiting, pass);
  expect(await pending).toMatchObject({ state: 'reserved' });
});

it('restores exhausted unchanged rejection guidance without a dispatch after restart', async () => {
  const service = mount();
  const input = draft('blocked', { defaultMaxAttempts: 1 });
  await service.commit(await reserve(service, input), reject('b'));
  expect(await mount().prepare(input)).toMatchObject({
    state: 'hit',
    result: {
      findings: [{ ruleId: 'b', message: 'Fix B' }],
      freshness: { source: 'rejection', budgets: [{ attemptsUsed: 0 }, { attemptsRemaining: 0, duplicate: true }] },
    },
  });
});
