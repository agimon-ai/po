import { REVIEW_CHANNEL, REVIEW_NOTICE_REF_KIND, type ReviewView } from '@agimon-ai/po-core/review';
import { expect, it } from 'vitest';

import { REVIEW_ACTIVITY_CHANNEL, REVIEW_NOTICE_KIND } from '../../src/constants/reviewActivity';
import {
  attentionCount,
  cardState,
  fixingRound,
  findingLocation,
  focusedEscalation,
  isBusy,
  needsYou,
  parseReviewView,
  reviewerLabel,
  suggestionRows,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/reviewModel';

const base: ReviewView = {
  sessionId: 's',
  reviewers: [
    { reviewerId: 'code', label: 'Code', escalateAfter: 3, state: 'clean', summary: '', findings: [], updatedAt: 1 },
    {
      reviewerId: 'story',
      label: 'Story',
      escalateAfter: 'never',
      state: 'clean',
      summary: '',
      findings: [],
      updatedAt: 1,
    },
  ],
  escalations: [],
  accepted: [],
  totals: { handled: 0, suggestions: 0, needsYou: 0 },
  updatedAt: 1,
};
const withReviewer = (state: ReviewView['reviewers'][number]['state'], extra = {}) => ({
  ...base,
  reviewers: [{ ...base.reviewers[0]!, state, ...extra }, base.reviewers[1]!],
});

it('mirrors the core channel and notice constants', () => {
  expect(REVIEW_ACTIVITY_CHANNEL).toBe(REVIEW_CHANNEL);
  expect(REVIEW_NOTICE_KIND).toBe(REVIEW_NOTICE_REF_KIND);
});

it('parses only well-formed frames and drops malformed items', () => {
  expect(parseReviewView(null)).toBeNull();
  expect(parseReviewView({ sessionId: 's' })).toBeNull();
  const parsed = parseReviewView({
    ...base,
    reviewers: [...base.reviewers, { bad: true }],
    escalations: [{ id: 'x', kind: 'nope' }],
  });
  expect(parsed?.reviewers).toHaveLength(2);
  expect(parsed?.escalations).toEqual([]);
});

it('orders card states needs-you > fixing > checking > suggestions > waits-in-approval > clean > off', () => {
  const repeat = {
    id: 'e',
    kind: 'repeat' as const,
    reviewerId: 'code',
    fingerprints: ['a'],
    rounds: [1, 2, 3],
    why: '',
    pausedAt: 1,
  };
  const goal = { ...repeat, id: 'g', reviewerId: 'goal', externalDecision: { kind: 'approval' as const, id: 'ap' } };
  expect(cardState(undefined)).toBe('clean');
  expect(cardState({ ...withReviewer('fixing'), escalations: [repeat] })).toBe('needs-you');
  expect(cardState(withReviewer('fixing'))).toBe('fixing');
  expect(cardState(withReviewer('checking'))).toBe('checking');
  expect(cardState({ ...base, totals: { ...base.totals, suggestions: 2 } })).toBe('suggestions');
  expect(cardState({ ...base, escalations: [goal] })).toBe('waits-in-approval');
  expect(cardState(base)).toBe('clean');
  expect(cardState({ ...base, reviewers: base.reviewers.map((item) => ({ ...item, state: 'off' as const })) })).toBe(
    'off',
  );
  expect(attentionCount({ ...base, escalations: [repeat, goal] })).toBe(1);
  expect(attentionCount({ ...base, escalations: [{ ...repeat, guidance: { status: 'queued', at: 1 } }] })).toBe(0);
  expect(needsYou({ ...base, escalations: [repeat, goal] }).map((item) => item.id)).toEqual(['e']);
  expect(focusedEscalation({ ...base, escalations: [repeat] }, 'e')?.id).toBe('e');
  expect(focusedEscalation({ ...base, escalations: [repeat] }, undefined)).toBeUndefined();
});

it('reports busy and the live round only for numeric limits', () => {
  expect(isBusy(withReviewer('checking'))).toBe(true);
  expect(isBusy(base)).toBe(false);
  expect(fixingRound(withReviewer('fixing', { round: 2 }))).toEqual({ label: 'Code', round: 2, of: 3 });
  expect(fixingRound(withReviewer('fixing'))).toBeUndefined();
  expect(reviewerLabel(base, 'story')).toBe('Story');
  expect(reviewerLabel(base, 'missing')).toBe('missing');
});

it('lists open advisory suggestions and drops accepted, escalated and auto findings', () => {
  const finding = (fingerprint: string, extra = {}) => ({
    fingerprint,
    severity: 'advisory' as const,
    delivery: 'held' as const,
    title: fingerprint,
    ...extra,
  });
  const view: ReviewView = {
    ...base,
    reviewers: [
      {
        ...base.reviewers[0]!,
        findings: [
          finding('held'),
          finding('accepted'),
          finding('escalated'),
          finding('auto', { severity: 'blocking', delivery: 'auto' }),
          finding('sent', { delivery: 'sent-once' }),
        ],
      },
      { ...base.reviewers[1]!, findings: [finding('story')] },
    ],
    accepted: [{ reviewerId: 'code', fingerprint: 'accepted', title: 'accepted', acceptedAt: 1 }],
    escalations: [
      { id: 'e', kind: 'repeat', reviewerId: 'code', fingerprints: ['escalated'], rounds: [1], why: '', pausedAt: 1 },
    ],
  };
  expect(suggestionRows(view).map((row) => row.finding.fingerprint)).toEqual(['held', 'sent', 'story']);
  expect(suggestionRows(view, 'story').map((row) => row.finding.fingerprint)).toEqual(['story']);
  expect(new Set(suggestionRows(view).map((row) => row.key)).size).toBe(3);
});

it('formats a code finding location and skips other evidence', () => {
  const finding = { fingerprint: 'f', severity: 'advisory' as const, delivery: 'held' as const, title: 't' };
  expect(findingLocation({ ...finding, evidence: { kind: 'code', path: 'a.ts', line: 4 } })).toBe('a.ts:4');
  expect(findingLocation({ ...finding, evidence: { kind: 'code', path: 'a.ts' } })).toBe('a.ts');
  expect(findingLocation({ ...finding, evidence: { kind: 'capture', reviewId: 'r' } })).toBeUndefined();
  expect(findingLocation(finding)).toBeUndefined();
});
