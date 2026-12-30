import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { beforeEach, expect, it } from 'vitest';

import { createReviewRounds } from '../../../src/services/reviewRounds';

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-review-rounds-'));
  return () => fs.rm(dir, { recursive: true, force: true });
});

const limits: Record<string, number | 'never'> = { code: 3, goal: 2, story: 'never' };
const mount = (extra: Partial<Parameters<typeof createReviewRounds>[0]> = {}) =>
  createReviewRounds({
    path,
    fs: createNodePlatform().env(dir),
    baseDirectory: dir,
    sessionId: 'session',
    escalateAfter: (id) => limits[id] ?? 3,
    ...extra,
  });

async function round(ledger: ReturnType<typeof createReviewRounds>, reviewer: string, fingerprints: string[]) {
  const ticket = await ledger.beginRound(reviewer, fingerprints);
  if (ticket.roundId) await ledger.delivered(ticket.roundId);
  return ticket;
}

it('escalates the same finding once, on round N', async () => {
  const ledger = mount();
  for (let index = 0; index < 3; index++) {
    const ticket = await round(ledger, 'code', ['a']);
    expect(ticket.deliver).toEqual(['a']);
    expect(ticket.escalate).toEqual([]);
  }
  const fourth = await round(ledger, 'code', ['a']);
  expect(fourth).toMatchObject({ deliver: [], escalate: ['a'], capped: false });
  const again = await round(ledger, 'code', ['a']);
  expect(again.escalate).toEqual([]);
  const state = await ledger.read();
  expect(state.escalations).toHaveLength(1);
  expect(state.escalations[0]).toMatchObject({
    kind: 'repeat',
    reviewerId: 'code',
    fingerprints: ['a'],
    rounds: [1, 2, 3],
  });
});

it('never escalates a reviewer with escalateAfter never', async () => {
  const ledger = mount({ runawayCap: 100 });
  for (let index = 0; index < 8; index++) expect((await round(ledger, 'story', ['s'])).escalate).toEqual([]);
  expect((await ledger.read()).escalations).toEqual([]);
});

it('different findings do not escalate and a resolved finding counts as handled', async () => {
  const ledger = mount();
  await round(ledger, 'code', ['a']);
  await round(ledger, 'code', ['b']);
  await round(ledger, 'code', ['c']);
  const ticket = await round(ledger, 'code', ['d']);
  expect(ticket.escalate).toEqual([]);
  const state = await ledger.read();
  expect(state.handled.code).toBe(3);
  expect(state.escalations).toEqual([]);
});

it('goal escalates after two delivered rounds and reviewers never share counters', async () => {
  const ledger = mount();
  await round(ledger, 'goal', ['g']);
  await round(ledger, 'code', ['g']);
  await round(ledger, 'goal', ['g']);
  expect((await round(ledger, 'goal', ['g'])).escalate).toEqual(['g']);
  expect((await round(ledger, 'code', ['g'])).escalate).toEqual([]);
});

it('a released reservation is not a round', async () => {
  const ledger = mount();
  for (let index = 0; index < 5; index++) {
    const ticket = await ledger.beginRound('code', ['a']);
    await ledger.released(ticket.roundId!);
  }
  expect((await ledger.read()).findings.code?.a).toBeUndefined();
  expect((await round(ledger, 'code', ['a'])).escalate).toEqual([]);
});

it('survives a restart', async () => {
  await round(mount(), 'code', ['a']);
  await round(mount(), 'code', ['a']);
  await round(mount(), 'code', ['a']);
  expect((await round(mount(), 'code', ['a'])).escalate).toEqual(['a']);
});

it('keeps and reports a corrupt file, then starts fresh', async () => {
  await fs.writeFile(path.join(dir, 'session.json'), '{not json');
  const reports: (string | undefined)[] = [];
  const ledger = mount({ onCorrupt: (_path, keptAs) => reports.push(keptAs) });
  expect((await ledger.beginRound('code', ['a'])).deliver).toEqual(['a']);
  expect(reports).toHaveLength(1);
  expect(await fs.readFile(reports[0]!, 'utf8')).toBe('{not json');
});

it('opens exactly one runaway item at the cap and a plain message clears it', async () => {
  const ledger = mount({ runawayCap: 6 });
  for (let index = 0; index < 6; index++) await round(ledger, index % 2 ? 'code' : 'story', ['f' + index]);
  const capped = await ledger.beginRound('code', ['new']);
  expect(capped).toMatchObject({ deliver: [], capped: true });
  await ledger.beginRound('story', ['other']);
  let state = await ledger.read();
  expect(state.escalations.filter((item) => item.kind === 'runaway')).toHaveLength(1);
  await ledger.resetOnPersonMessage();
  state = await ledger.read();
  expect(state.escalations).toEqual([]);
  expect((await ledger.beginRound('code', ['new'])).deliver).toEqual(['new']);
});

it('a plain message never clears repeat escalations', async () => {
  const ledger = mount();
  for (let index = 0; index < 4; index++) await round(ledger, 'code', ['a']);
  await ledger.resetOnPersonMessage();
  expect((await ledger.read()).escalations).toHaveLength(1);
});

it('accept and admitted guidance clear escalations; accepted findings are never auto-delivered', async () => {
  const ledger = mount();
  for (let index = 0; index < 4; index++) await round(ledger, 'code', ['a', 'b']);
  const [escalation] = (await ledger.read()).escalations;
  await ledger.accept([{ reviewerId: 'code', fingerprint: 'a', title: 'A' }]);
  let state = await ledger.read();
  expect(state.escalations[0]?.fingerprints).toEqual(['b']);
  expect((await ledger.beginRound('code', ['a', 'b'])).deliver).toEqual([]);
  await ledger.setGuidance(escalation!.id, 'queued');
  expect((await ledger.read()).escalations[0]?.guidance?.status).toBe('queued');
  await ledger.setGuidance(escalation!.id, 'admitted');
  state = await ledger.read();
  expect(state.escalations).toEqual([]);
  expect(state.resumedAt).toBeTypeOf('number');
  await ledger.undoAccept('code', ['a']);
  expect((await ledger.beginRound('code', ['a', 'b'])).deliver).toEqual(['a', 'b']);
});

it('openEscalation is idempotent for the same findings and keeps the external decision', async () => {
  const ledger = mount();
  const first = await ledger.openEscalation('goal', { fingerprints: ['g'], why: 'Goal review failed twice' });
  const second = await ledger.openEscalation('goal', {
    fingerprints: ['g'],
    why: 'Goal review failed twice',
    externalDecision: { kind: 'approval', id: 'ap-1' },
  });
  expect(second).toBe(first);
  const state = await ledger.read();
  expect(state.escalations).toHaveLength(1);
  expect(state.escalations[0]?.externalDecision).toEqual({ kind: 'approval', id: 'ap-1' });
  await ledger.resolve('goal');
  expect((await ledger.read()).escalations).toEqual([]);
});

it('reads the legacy follow-up count when no ledger exists', async () => {
  const legacy = path.join(dir, 'legacy.json');
  await fs.writeFile(legacy, JSON.stringify({ committed: 2, reserved: [] }));
  const ledger = mount({ legacyBudgetPath: legacy, runawayCap: 3 });
  await round(ledger, 'code', ['a']);
  expect((await ledger.beginRound('code', ['b'])).capped).toBe(true);
});

it('close, resolve by fingerprint, failed guidance, notified flags and unknown ids', async () => {
  const ledger = mount();
  await ledger.delivered('missing');
  await ledger.released('missing');
  expect(await ledger.close('missing', 'guidance')).toBeUndefined();
  expect(await ledger.setGuidance('missing', 'failed')).toBeUndefined();
  for (let index = 0; index < 4; index++) await round(ledger, 'code', ['a', 'b']);
  const [item] = (await ledger.read()).escalations;
  expect((await ledger.setGuidance(item!.id, 'failed', 'offline'))?.guidance).toMatchObject({
    status: 'failed',
    error: 'offline',
  });
  await ledger.markNotified([item!.id]);
  expect((await ledger.read()).escalations[0]?.notified).toBe(true);
  await ledger.resolve('code', ['a']);
  expect((await ledger.read()).escalations[0]?.fingerprints).toEqual(['b']);
  expect((await ledger.close(item!.id, 'change-rule'))?.id).toBe(item!.id);
  expect((await ledger.read()).escalations).toEqual([]);
  expect((await round(ledger, 'code', ['b'])).deliver).toEqual(['b']);
});

it('continue clears a runaway item and resets the cap', async () => {
  const ledger = mount({ runawayCap: 1 });
  await round(ledger, 'code', ['a']);
  await ledger.beginRound('code', ['b']);
  const runaway = (await ledger.read()).escalations.find((item) => item.kind === 'runaway');
  expect(runaway).toBeDefined();
  await ledger.close(runaway!.id, 'continue');
  expect((await ledger.beginRound('code', ['b'])).capped).toBe(false);
});

it('repeat escalations resolve on their own when their findings disappear', async () => {
  const ledger = mount();
  for (let index = 0; index < 4; index++) await round(ledger, 'code', ['a']);
  await round(ledger, 'code', []);
  expect((await ledger.read()).escalations).toEqual([]);
});
