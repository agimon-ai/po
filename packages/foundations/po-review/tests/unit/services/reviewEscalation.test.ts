import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { ReviewerSnapshot } from '@agimon-ai/po-core/review';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { beforeEach, expect, it, vi } from 'vitest';

import { createReviewActivity } from '../../../src/services/reviewActivity';
import { createReviewEscalation, openAsks } from '../../../src/services/reviewEscalation';
import type { ReviewNotice } from '../../../src/services/reviewEscalation/type';
import { createReviewEscalationHandler } from '../../../src/services/reviewEscalationApi';
import { createReviewRounds } from '../../../src/services/reviewRounds';
import type { ReviewRoundsLedger } from '../../../src/services/reviewRounds/type';

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-review-escalation-'));
  return () => fs.rm(dir, { recursive: true, force: true });
});

const finding = (fingerprint: string, severity: 'blocking' | 'advisory' = 'blocking') => ({
  fingerprint,
  severity,
  delivery: severity === 'blocking' ? ('auto' as const) : ('held' as const),
  title: 'Finding ' + fingerprint,
});

function setup(
  extra: {
    admit?: (message: unknown, key: string) => Promise<void>;
    notify?: (notice: ReviewNotice) => Promise<void>;
  } = {},
) {
  let ledger: ReviewRoundsLedger | undefined;
  const activity = createReviewActivity({ sessionId: 's1', ledger: () => ledger!, debounceMs: 1 });
  ledger = createReviewRounds({
    path,
    fs: createNodePlatform().env(dir),
    baseDirectory: dir,
    sessionId: 's1',
    escalateAfter: (id) => activity.escalateAfter(id),
  });
  const asks: number[] = [];
  const notices: ReviewNotice[] = [];
  const act = vi.fn(async () => undefined);
  let findings = [finding('a'), finding('w', 'advisory')];
  const snapshot = (): ReviewerSnapshot => ({
    reviewerId: 'code',
    state: 'fixing',
    summary: '',
    findings,
    updatedAt: 1,
  });
  activity.register({ id: 'code', label: 'Code', escalateAfter: 3, snapshot, subscribe: () => () => undefined, act });
  activity.register({
    id: 'goal',
    label: 'Goal',
    escalateAfter: 2,
    snapshot: () => ({ reviewerId: 'goal', state: 'fixing', summary: '', findings: [], updatedAt: 1 }),
    subscribe: () => () => undefined,
  });
  const escalation = createReviewEscalation({
    activity,
    ledger: () => ledger!,
    publishAsks: (count, source) => {
      expect(source).toBe('review');
      asks.push(count);
    },
    notify: extra.notify ?? (async (notice) => void notices.push(notice)),
    admitMessage: extra.admit ?? (async () => undefined),
  });
  const escalate = async () => {
    for (let index = 0; index < 4; index++) {
      const ticket = await activity.beginRound('code', ['a']);
      if (ticket.roundId) await activity.delivered(ticket.roundId);
    }
  };
  return {
    activity,
    escalation,
    ledger: ledger!,
    asks,
    notices,
    act,
    escalate,
    setFindings: (next: typeof findings) => (findings = next),
  };
}

it('sends one notice per batch with ref kind review and publishes asks', async () => {
  const { escalate, notices, asks, activity } = setup();
  await escalate();
  await vi.waitFor(() => expect(notices).toHaveLength(1));
  expect(notices[0]).toMatchObject({ attention: true, level: 'warning', ref: { kind: 'review' } });
  activity.changed();
  await vi.waitFor(() => expect(asks.at(-1)).toBe(1));
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(notices).toHaveLength(1);
});

it('rejects external decisions even in a confirmed mixed batch or local undo', async () => {
  const { activity, escalation, act } = setup();
  await activity.openEscalation('code', {
    fingerprints: ['external'],
    why: 'Held',
    externalDecision: { kind: 'approval', id: 'a1' },
  });
  for (const fingerprints of [['external'], ['a', 'external']]) {
    const input = { reviewerId: 'code', fingerprints, confirm: true };
    expect((await escalation.accept(input)).status).toBe(409);
    expect((await escalation.undoAccept(input)).status).toBe(409);
  }
  expect(act).not.toHaveBeenCalled();
  expect((await escalation.accept({ reviewerId: 'code', fingerprints: ['a'], confirm: true })).status).toBe(200);
});

it('a goal escalation with an external decision sends no notice and is not counted', async () => {
  const { activity, notices, asks } = setup();
  await activity.openEscalation('goal', {
    fingerprints: ['g'],
    why: 'Goal review failed twice',
    externalDecision: { kind: 'approval', id: 'ap' },
  });
  await vi.waitFor(() => expect(asks.at(-1)).toBe(0));
  expect(notices).toEqual([]);
  expect(openAsks(await activity.view())).toBe(0);
});

it('keeps the notice flag unset when delivery fails so it retries later', async () => {
  let fail = true;
  const sent: ReviewNotice[] = [];
  const { escalate, activity, ledger } = setup({
    notify: async (notice) => {
      if (fail) throw new Error('offline');
      sent.push(notice);
    },
  });
  await escalate();
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect((await ledger.read()).escalations[0]?.notified).toBeUndefined();
  fail = false;
  activity.changed();
  await vi.waitFor(() => expect(sent).toHaveLength(1));
});

it('guidance is queued, then admitted, and failure keeps the item with an error', async () => {
  const admitted: { message: unknown; key: string }[] = [];
  let reject = false;
  const { escalate, escalation, ledger } = setup({
    admit: async (message, key) => {
      if (reject) throw new Error('busy');
      admitted.push({ message, key });
    },
  });
  await escalate();
  const [item] = (await ledger.read()).escalations;
  expect((await escalation.guidance({ escalationId: 'nope', text: 'x' })).status).toBe(404);
  expect((await escalation.guidance({ escalationId: item!.id, text: '   ' })).status).toBe(400);
  reject = true;
  const failed = await escalation.guidance({ escalationId: item!.id, text: 'Use a type guard' });
  expect(failed.status).toBe(200);
  expect((await ledger.read()).escalations[0]?.guidance).toMatchObject({ status: 'failed', error: 'busy' });
  reject = false;
  const queued = await escalation.guidance({ escalationId: item!.id, text: 'Use a type guard' });
  expect(queued.status).toBe(200);
  expect(admitted[0]?.message).toMatchObject({ type: 'po-review/guidance', details: { escalationId: item!.id } });
  expect((await ledger.read()).escalations[0]?.guidance?.status).toBe('queued');
  expect((await escalation.guidance({ escalationId: item!.id, text: 'again' })).status).toBe(409);
  await escalation.admitted(item!.id);
  const state = await ledger.read();
  expect(state.escalations).toEqual([]);
  expect(state.resumedAt).toBeTypeOf('number');
});

it('accept needs confirm for blocking findings, rejects doubles, and undo restores', async () => {
  const { escalate, escalation, ledger, act } = setup();
  await escalate();
  expect((await escalation.accept({ reviewerId: 'code', fingerprints: ['a'] })).status).toBe(409);
  expect((await escalation.accept({ reviewerId: 'code', fingerprints: ['a'], confirm: true })).status).toBe(200);
  expect((await ledger.read()).escalations).toEqual([]);
  expect((await escalation.accept({ reviewerId: 'code', fingerprints: ['a'], confirm: true })).status).toBe(409);
  expect((await escalation.accept({ reviewerId: 'code', fingerprints: ['w'] })).status).toBe(200);
  expect((await escalation.accept({ reviewerId: 'code', fingerprints: ['zzz'] })).status).toBe(409);
  expect((await escalation.undoAccept({ reviewerId: 'code', fingerprints: ['a'] })).status).toBe(200);
  expect((await escalation.undoAccept({ reviewerId: 'code', fingerprints: ['a'] })).status).toBe(404);
  expect(act).toHaveBeenCalledWith({ kind: 'accept', fingerprints: ['a'] }, undefined);
});

it('requests forward to the reviewer; change-rule closes the item; continue only for runaway', async () => {
  const { escalate, escalation, ledger, act } = setup();
  await escalate();
  const [item] = (await ledger.read()).escalations;
  expect((await escalation.request({ kind: 'fix-suggestions', reviewerId: 'code', fingerprints: ['w'] })).status).toBe(
    200,
  );
  expect((await escalation.request({ kind: 'fix-suggestions', reviewerId: 'goal', fingerprints: ['w'] })).status).toBe(
    409,
  );
  expect((await escalation.request({ kind: 'continue', escalationId: item!.id })).status).toBe(409);
  expect((await escalation.request({ kind: 'continue', escalationId: 'missing' })).status).toBe(404);
  expect((await escalation.request({ kind: 'nope' })).status).toBe(400);
  expect(
    (await escalation.request({ kind: 'change-rule', reviewerId: 'code', fingerprints: ['a'], escalationId: item!.id }))
      .status,
  ).toBe(200);
  expect(act).toHaveBeenCalledTimes(2);
  expect((await ledger.read()).escalations).toEqual([]);
});

it('the HTTP handler maps actions, methods and bodies and always returns the view', async () => {
  const { escalation } = setup();
  const handler = createReviewEscalationHandler(() => escalation);
  const post = (action: string, body: string) =>
    handler.fetch(new Request('http://x/api/review/' + action, { method: 'POST', body }));
  expect((await handler.fetch(new Request('http://x/api/review/guidance'))).status).toBe(405);
  expect((await post('bogus', '{}')).status).toBe(404);
  expect((await post('guidance', 'not json')).status).toBe(400);
  const stale = await post('guidance', JSON.stringify({ escalationId: 'gone', text: 'x' }));
  expect(stale.status).toBe(404);
  expect(await stale.json()).toHaveProperty('view.sessionId', 's1');
  expect((await post('accept', '{}')).status).toBe(400);
  expect((await post('undo-accept', '{}')).status).toBe(400);
  expect((await post('request', '{}')).status).toBe(400);
  const starting = createReviewEscalationHandler(() => undefined);
  expect((await starting.fetch(new Request('http://x/api/review/accept', { method: 'POST', body: '{}' }))).status).toBe(
    503,
  );
});

it('republishes asks from the persisted ledger when a session starts again', async () => {
  const before = setup();
  await before.escalate();
  await vi.waitFor(() => expect(before.asks.at(-1)).toBe(1));
  before.escalation.dispose();
  before.activity.dispose();
  // A restarted session builds a fresh runtime over the same ledger file and publishes its asks at start.
  const after = setup();
  after.activity.changed();
  await vi.waitFor(() => expect(after.asks.at(-1)).toBe(1));
  expect(after.notices).toEqual([]);
});
