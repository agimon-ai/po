import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { ReviewerSnapshot, ReviewView } from '@agimon-ai/po-core/review';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { beforeEach, expect, it, vi } from 'vitest';

import { createReviewActivity } from '../../../src/services/reviewActivity';
import { createReviewRounds } from '../../../src/services/reviewRounds';
import type { ReviewRoundsLedger } from '../../../src/services/reviewRounds/type';

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-review-activity-'));
  return () => fs.rm(dir, { recursive: true, force: true });
});

function setup() {
  const views: ReviewView[] = [];
  let ledger: ReviewRoundsLedger | undefined;
  const activity = createReviewActivity({
    sessionId: 's1',
    ledger: () => ledger!,
    publish: (view) => views.push(view),
    debounceMs: 1,
  });
  ledger = createReviewRounds({
    path,
    fs: createNodePlatform().env(dir),
    baseDirectory: dir,
    sessionId: 's1',
    escalateAfter: (id) => activity.escalateAfter(id),
  });
  return { activity, views, ledger };
}

const snapshot = (reviewerId: string, extra: Partial<ReviewerSnapshot> = {}): ReviewerSnapshot => ({
  reviewerId,
  state: 'clean',
  summary: 'Clean',
  findings: [],
  updatedAt: 1,
  ...extra,
});

it('merges reviewer snapshots with ledger escalations and publishes after a debounce', async () => {
  const { activity, views } = setup();
  let listener: (() => void) | undefined;
  let current = snapshot('code', {
    state: 'fixing',
    findings: [{ fingerprint: 'a', severity: 'blocking', delivery: 'auto', title: 'No any' }],
  });
  const reg = activity.register({
    id: 'code',
    label: 'Code',
    escalateAfter: 3,
    snapshot: () => current,
    subscribe: (next) => {
      listener = next;
      return () => (listener = undefined);
    },
  });
  activity.register({
    id: 'story',
    label: 'Story',
    escalateAfter: 'never',
    snapshot: () =>
      snapshot('story', {
        findings: [{ fingerprint: 's', severity: 'advisory', delivery: 'sent-once', title: 'Contrast' }],
      }),
    subscribe: () => () => undefined,
  });
  for (let index = 0; index < 4; index++) {
    const ticket = await activity.beginRound('code', ['a']);
    if (ticket.roundId) await activity.delivered(ticket.roundId);
  }
  await vi.waitFor(() => expect(views.at(-1)?.escalations).toHaveLength(1));
  const view = views.at(-1)!;
  expect(view.reviewers.map((item) => [item.reviewerId, item.state])).toEqual([
    ['code', 'needs-you'],
    ['story', 'clean'],
  ]);
  expect(view.escalations[0]).toMatchObject({ reviewerId: 'code', title: 'No any', rounds: [1, 2, 3] });
  expect(view.escalations[0]).not.toHaveProperty('notified');
  expect(view.totals).toEqual({ handled: 0, suggestions: 1, needsYou: 1 });
  current = snapshot('code');
  listener?.();
  reg.dispose();
  await vi.waitFor(() => expect(views.at(-1)?.reviewers.map((item) => item.reviewerId)).toEqual(['story']));
  expect(listener).toBeUndefined();
});

it('reports the live round only while fixing with a numeric limit', async () => {
  const { activity } = setup();
  activity.register({
    id: 'code',
    label: 'Code',
    escalateAfter: 3,
    snapshot: () => snapshot('code', { state: 'fixing' }),
    subscribe: () => () => undefined,
  });
  const ticket = await activity.beginRound('code', ['a']);
  await activity.delivered(ticket.roundId!);
  expect((await activity.view()).reviewers[0]?.round).toBe(1);
});

it('stacks registrations of one id and forwards reviewer actions', async () => {
  const { activity } = setup();
  const act = vi.fn(async () => undefined);
  const old = activity.register({
    id: 'code',
    label: 'Old',
    escalateAfter: 3,
    snapshot: () => snapshot('code'),
    subscribe: () => () => undefined,
  });
  activity.register({
    id: 'code',
    label: 'New',
    escalateAfter: 2,
    snapshot: () => snapshot('code'),
    subscribe: () => () => undefined,
    act,
  });
  expect(activity.escalateAfter('code')).toBe(2);
  old.dispose();
  expect(activity.reviewer('code')?.label).toBe('New');
  expect(await activity.act('code', { kind: 'fix-suggestions', fingerprints: ['a'] })).toBe(true);
  expect(await activity.act('missing', { kind: 'continue' })).toBe(false);
  expect(act).toHaveBeenCalledOnce();
  expect(activity.escalateAfter('missing')).toBe('never');
});

it('skips a reviewer whose snapshot throws and reports the error', async () => {
  const errors: unknown[] = [];
  let ledger: ReviewRoundsLedger | undefined;
  const activity = createReviewActivity({
    sessionId: 's1',
    ledger: () => ledger!,
    onError: (error) => errors.push(error),
  });
  ledger = createReviewRounds({
    path,
    fs: createNodePlatform().env(dir),
    baseDirectory: dir,
    sessionId: 's1',
    escalateAfter: () => 3,
  });
  activity.register({
    id: 'bad',
    label: 'Bad',
    escalateAfter: 3,
    snapshot: () => {
      throw new Error('boom');
    },
    subscribe: () => () => undefined,
  });
  expect((await activity.view()).reviewers).toEqual([]);
  expect(errors).toHaveLength(1);
  activity.dispose();
  expect(() =>
    activity.register({
      id: 'x',
      label: 'X',
      escalateAfter: 3,
      snapshot: () => snapshot('x'),
      subscribe: () => () => undefined,
    }),
  ).toThrow();
});
