import { expect, it } from 'vitest';

import { ContextTimeline } from '../src/services/fastComputerUse/contextTimeline';
import { MainReview } from '../src/services/fastComputerUse/mainReview';

it('replays the Trial 52 launch without moving later evidence into an earlier proposal', () => {
  const ledger = new ContextTimeline();
  ledger.direct(true);
  const first = ledger.project('actor', 24, 22);
  ledger.direct(false);
  const operation = ledger.begin();
  const pending = ledger.project('live', 24, 22);
  ledger.settle(operation, 'sent', 25);
  const second = ledger.project('actor', 25, 23);
  const frame = { decision: 26, sample: 1, capturedAt: 1798347493607 };
  const read = ledger.project('reactor', 26, 23, frame);
  const result = {};
  ledger.link([result], read);
  ledger.assess(result, { stuck: true, note: 'unsupported tools' });
  expect(first.operation).toBeUndefined();
  expect(pending.operation?.receipt).toBe('pending');
  expect(second.operation?.receipt).toBe('sent');
  expect(second.person).toBe(first.person);
  expect(second.direction).not.toBe(first.direction);
  expect(second.assessment).toBeUndefined();
  expect(ledger.project('actor', 26, 24).assessment).toMatchObject({ call: read.call, frame, stuck: true });
  expect(JSON.stringify(ledger.project('live', 26, 24))).not.toContain('unsupported');
  const review = new MainReview();
  review.observe({ id: 24, reason: 'stuck', step: 26, note: 'unsupported tools' });
  review.observe({ id: 25, reason: 'progress', step: 26 });
  expect(review.progress().issue?.id).toBe(24);
  ledger.direct(false);
  expect(ledger.project('actor', 26, 25).assessment).toBeUndefined();
});

it('separates narration from playback, even across a new direction and a skipped line', () => {
  const ledger = new ContextTimeline();
  ledger.direct(true);
  const speech = ledger.speech();
  const before = ledger.project('actor', 16, 16);
  const revision = ledger.evidence;
  const busy = ledger.speech();
  expect(speech.deliver('completed')).toBe(false);
  expect(busy.skipped()).toBe(true);
  expect(busy.deliver('completed')).toBe(false);
  expect(ledger.evidence).toBe(revision);
  expect(speech.deliver('started')).toBe(true);
  expect(speech.deliver('started')).toBe(false);
  expect(ledger.evidence).toBeGreaterThan(revision);
  ledger.direct(false);
  const during = ledger.project('reactor', 17, 16);
  expect(speech.deliver('interrupted')).toBe(true);
  expect(speech.deliver('completed')).toBe(false);
  expect(before.speech?.state).toBe('requested');
  expect(during.speech?.state).toBe('started');
  expect(during.speech?.direction).not.toBe(during.direction);
  expect(ledger.project('main', 17, 16).speech?.state).toBe('interrupted');
  const next = ledger.speech();
  expect(next.deliver('unknown')).toBe(true);
  expect(next.deliver('completed')).toBe(false);
  expect(ledger.project('actor', 17, 16).speech?.state).toBe('unknown');
  ledger.clear();
  expect(next.deliver('completed')).toBe(false);
  expect(ledger.project('live', 0, 0).speech).toBeUndefined();
});

it('keeps visual changes separate from delivery and fences late results after reset', () => {
  const timeline = new ContextTimeline();
  const id = timeline.begin();
  timeline.settle(id, 'unknown', 1);
  timeline.observed(id, true);
  expect(timeline.project('main', 1, 1).operation).not.toHaveProperty('visualChange');
  timeline.clear();
  const current = timeline.begin();
  timeline.settle(id, 'sent');
  expect(timeline.project('live', 0, 0).operation?.receipt).toBe('pending');
  timeline.settle(current, 'sent', 1);
  timeline.observed(current, false);
  expect(timeline.project('reactor', 1, 1).operation).toMatchObject({ receipt: 'sent', visualChange: false });
});

it('keeps prior attempts and only invalidates the evidence a proposal depended on', () => {
  const ledger = new ContextTimeline();
  ledger.direct(true);
  const line = ledger.speech(1);
  const action = {};
  const source = ledger.project('actor', 0, 1);
  ledger.link([action], source);
  line.deliver('interrupted');
  expect(ledger.current(action, ['speech'])).toBe(false);
  expect(ledger.current(action, ['operation'])).toBe(true);
  for (let i = 1; i <= 3; i++) {
    const id = ledger.begin('press', source.call);
    ledger.settle(id, 'sent', i);
  }
  const current = ledger.project('actor', 3, 1);
  expect(current.previousAttempts?.map((item) => item.step)).toEqual([1, 2]);
  expect(current.operation?.step).toBe(3);
  expect(ledger.current(action, ['operation'])).toBe(false);
  expect(ledger.current(action)).toBe(true);
  ledger.direct(false);
  expect(ledger.current(action)).toBe(false);
  expect(source.previousAttempts).toEqual([]);
});

it('does not rebase a late Reactor result to a later direction or a cleared session', () => {
  const ledger = new ContextTimeline();
  ledger.direct(true);
  const result = {};
  const read = ledger.project('reactor', 1, 1, { decision: 1, sample: 3, capturedAt: 123 });
  ledger.link([result], read);
  ledger.direct(false);
  ledger.assess(result, { note: 'Old observation' });
  expect(ledger.project('actor', 1, 2).assessment).toBeUndefined();
  ledger.clear();
  expect(ledger.current(result)).toBe(false);
});
