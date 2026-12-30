import fs from 'node:fs';
import path from 'node:path';

import { expect, it, vi } from 'vitest';

import { fixture } from './storyReviewFixture';
it('checkpoints detached reviews and never retries a dispatched call after restart', async () => {
  const { open, review } = await fixture();
  const state = open();
  await Promise.all(
    ['queued', 'dispatched', 'completed', 'unsent', 'aborted', 'failed-retryable'].map((status) =>
      state.put({ ...review, status, reviewId: status }),
    ),
  );
  await state.flush();
  const canResume = vi.fn(async () => true);
  const restored = open();
  const resume = await restored.recover({
    current: async (r) => r.reviewId !== 'completed',
    evidence: async (r) => r.reviewId !== 'queued',
    canResume,
  });
  expect(resume.map((r) => r.status)).toEqual(['unsent']);
  expect(canResume).toHaveBeenCalledTimes(1);
  expect((await open().list()).map((r) => r.status)).toEqual([
    'evidence-missing',
    'uncertain',
    'stale',
    'unsent',
    'aborted',
    'failed-retryable',
  ]);
});
it('rejects inline images and corrupt or cross-session checkpoints', async () => {
  const { open, review, root } = await fixture();
  const state = open();
  await state.put(review);
  expect(() =>
    state.put({ ...review, provenance: { ...review.provenance, interactionCoverage: { base64: 'data' } } }),
  ).toThrow(/image/);
  const file = path.join(root, 'po-style-system/reviews/session.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessionId: 'other', reviews: [], targets: [] }));
  await expect(open().list()).rejects.toThrow(/Invalid/);
});
it('recovers a verified match without rebilling and preserves uncertainty across missing evidence', async () => {
  const { open, review } = await fixture();
  const state = open();
  await state.put({ ...review, attempts: [{ state: 'completed' }] });
  await state.put({ ...review, reviewId: 'lost', status: 'queued', attempts: [{ state: 'dispatched' }] });
  const checks = { current: async () => true, evidence: async () => false, canResume: vi.fn(async () => true) };
  expect(await state.recover(checks)).toEqual([]);
  expect((await open().list()).map((r) => r.status)).toEqual(['evidence-missing', 'evidence-missing']);
  expect(await open().recover({ ...checks, evidence: async () => true })).toEqual([]);
  expect(await open().list()).toMatchObject([
    { status: 'completed' },
    { status: 'uncertain', attempts: [{ state: 'uncertain' }] },
  ]);
  expect(checks.canResume).not.toHaveBeenCalled();
});
it('does not replay a provider chain interrupted before a repair or fallback', async () => {
  const { open, review } = await fixture();
  await open().put({
    ...review,
    status: 'unsent',
    attempts: [{ state: 'dispatched' }, { state: 'failed-retryable' }, { state: 'unsent' }],
  });
  const canResume = vi.fn(async () => true);
  expect(await open().recover({ current: async () => true, evidence: async () => true, canResume })).toEqual([]);
  expect((await open().list())[0]?.status).toBe('uncertain');
  expect(canResume).not.toHaveBeenCalled();
});
