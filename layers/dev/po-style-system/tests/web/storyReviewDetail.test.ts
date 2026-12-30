import { describe, expect, it } from 'vitest';

import {
  matchStoryReviews,
  storyFindingFingerprint,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/storyReviewDetail';
import storyReviewDetailWebFill from '../../src/extensions/workspaces/sessions/(frontend)/fill/Story.review.detail.web';
import { storyFindingFingerprint as serverStoryFindingFingerprint } from '../../src/services/storyReview/activity';
import type { StoryReviewDetail } from '../../src/types/storyReviewApi';

function makeRow(
  overrides: Partial<StoryReviewDetail> & { storyPath?: string; storyExport?: string } = {},
): StoryReviewDetail {
  const { storyPath = 'Card.stories.tsx', storyExport = 'Default', ...rest } = overrides;
  return {
    reviewId: 'review-1',
    revision: 1,
    status: 'completed',
    artifactId: 'saved',
    targetApprovalStatus: 'none',
    stale: false,
    capturedAt: 100,
    humanApproval: 'not-granted',
    evaluations: [],
    dispositions: [],
    findingCounts: { warn: 2, error: 0, human: 0 },
    findings: [
      {
        frameId: 'pressed',
        findingId: 'finding-pressed',
        message: 'Invite is hard to tap',
        ruleId: 'touch-target',
        phase: 'after',
        severity: 'warn',
      },
      {
        frameId: 'focus',
        findingId: 'finding-focus',
        message: 'Role has no focus ring',
        ruleId: 'focus-ring',
        phase: 'after',
        severity: 'warn',
      },
    ],
    provenance: {
      componentTitle: 'Card',
      storyExport,
      storyPath,
      sourceProjectPath: '.',
      renderHostPath: '.',
      platform: 'web',
      resolvedColorScheme: 'light',
      viewport: { width: 1280, height: 800 },
      fixtureArgsDigest: 'args',
      renderContextFingerprint: 'context',
      capturePolicy: 'saved',
      interactionCoverage: [],
      incompleteEvidence: [],
      frameManifest: ['rest', 'focus', 'pressed'].map((frameId) => ({ frameId, path: frameId, sha256: frameId })),
    },
    ...rest,
  };
}

describe('storyReviewDetail', () => {
  it('uses the same fingerprint format as the server story reviewer', () => {
    expect(storyFindingFingerprint('Card.stories.tsx', 'Default', 'Role has no focus ring')).toBe(
      serverStoryFindingFingerprint('Card.stories.tsx', 'Default', 'Role has no focus ring'),
    );
  });

  it('matches rows by fingerprint and picks the frame of the first matched finding', () => {
    const card = makeRow({ reviewId: 'card-1' });
    const other = makeRow({ reviewId: 'other-1', storyPath: 'Button.stories.tsx', storyExport: 'Primary' });

    const matches = matchStoryReviews([other, card], ['Card.stories.tsx::Default::Role has no focus ring']);

    expect(matches).toEqual([{ row: card, frameId: 'focus' }]);
  });

  it('deduplicates multiple captures of the same story by latest capturedAt and revision', () => {
    const older = makeRow({ reviewId: 'card-old', capturedAt: 100, revision: 1 });
    const newer = makeRow({ reviewId: 'card-new', capturedAt: 200, revision: 2 });
    const sameTimeHigherRev = makeRow({ reviewId: 'card-rev3', capturedAt: 200, revision: 3 });

    const matches = matchStoryReviews(
      [older, newer, sameTimeHigherRev],
      ['Card.stories.tsx::Default::Invite is hard to tap'],
    );

    expect(matches).toEqual([{ row: sameTimeHigherRev, frameId: 'pressed' }]);
  });

  it('orders matched stories by fingerprint order and ignores unmatched or empty inputs', () => {
    const card = makeRow({ reviewId: 'card-1' });
    const button = makeRow({ reviewId: 'button-1', storyPath: 'Button.stories.tsx', storyExport: 'Primary' });

    expect(matchStoryReviews([card, button], [])).toEqual([]);
    expect(matchStoryReviews([], ['Card.stories.tsx::Default::Role has no focus ring'])).toEqual([]);
    expect(matchStoryReviews([card], ['Unknown.stories.tsx::Default::Missing'])).toEqual([]);

    const matches = matchStoryReviews(
      [card, button],
      ['Button.stories.tsx::Primary::Invite is hard to tap', 'Card.stories.tsx::Default::Role has no focus ring'],
    );

    expect(matches.map((m) => ({ reviewId: m.row.reviewId, frameId: m.frameId }))).toEqual([
      { reviewId: 'button-1', frameId: 'pressed' },
      { reviewId: 'card-1', frameId: 'focus' },
    ]);
  });

  it('exports a valid review.detail data fill for reviewerId story', () => {
    expect(storyReviewDetailWebFill.slot).toBe('review.detail');
    expect(storyReviewDetailWebFill.id).toBe('story');
    expect(storyReviewDetailWebFill.data).toMatchObject({
      version: 1,
      reviewerId: 'story',
      component: expect.any(Function),
    });
  });
});
