import { driveChannel, renderPlugin } from '@agimon-ai/po-web-dashboard/testing';
import { afterEach, describe, expect, it } from 'vitest';

import {
  codeReview,
  codeReviewActivitySource,
  codeReviewChannel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/codeReviewStore';
import { CodeReviewDetail } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/CodeReviewSheet';
import codeDetailFill from '../../src/extensions/workspaces/sessions/(frontend)/fill/Code.review.detail.web';
import type { CodeReviewView } from '../../src/types/webCodeReview';

const view: CodeReviewView = {
  reviewer: 'available',
  reviewing: [{ boundary: 'alpha', files: 2, startedAt: Date.now() - 12_000 }],
  waiting: [],
  reviewed: 3,
  failed: 0,
  findings: [
    {
      key: 'k1',
      fingerprint: 'src/a.ts:no-console-log#abc',
      path: 'src/a.ts',
      line: 4,
      ruleId: 'no-console-log',
      severity: 'warn',
      message: 'console.log left in production code.',
      delivery: 'held',
    },
    {
      key: 'k2',
      fingerprint: 'src/b.ts:no-any-type#def',
      path: 'src/b.ts',
      line: 9,
      ruleId: 'no-any-type',
      severity: 'error',
      message: 'Explicit any on result.',
      delivery: 'sent',
    },
  ],
};

afterEach(() => {
  codeReview.reset();
});

/**
 * The cockpit half, mounted with the props the host sends. The host swaps a
 * throwing component for a fallback, so a broken one would otherwise be invisible.
 */
describe('the lint review channel and detail fill', () => {
  it('accepts the session view at the parse gate and rejects anything else', () => {
    expect(driveChannel(codeReviewChannel, 's1', view)).toEqual({ accepted: true });
    expect(codeReview.select(codeReview.store.state, 's1').view?.findings).toHaveLength(2);
    expect(driveChannel(codeReviewChannel, 's2', { reviewer: 'maybe', findings: [] }).accepted).toBe(false);
    expect(driveChannel(codeReviewChannel, 's2', 'junk').accepted).toBe(false);
    expect(codeReview.store.state.s2).toBeUndefined();
  });

  it('is active only while a boundary is reviewing', () => {
    expect(codeReviewActivitySource.isActive('s1')).toBe(false);
    driveChannel(codeReviewChannel, 's1', {
      ...view,
      reviewing: [],
      waiting: [{ boundary: 'Unassigned', files: 1 }],
    });
    expect(codeReviewActivitySource.isActive('s1')).toBe(false);
    driveChannel(codeReviewChannel, 's1', view);
    expect(codeReviewActivitySource.isActive('s1')).toBe(true);
    driveChannel(codeReviewChannel, 's1', { ...view, reviewing: [] });
    expect(codeReviewActivitySource.isActive('s1')).toBe(false);
    expect(codeReviewActivitySource.isActive(null)).toBe(false);
  });

  it('registers the code reviewer detail fill for review.detail', () => {
    expect(codeDetailFill.data).toEqual({
      version: 1,
      reviewerId: 'code',
      component: CodeReviewDetail,
    });
  });

  it('renders inline code findings filtered to the given fingerprints without an overlay shell', () => {
    expect(renderPlugin(CodeReviewDetail, { sessionId: 's1', fingerprints: [] }).html).toBe('');
    driveChannel(codeReviewChannel, 's1', view);

    const all = renderPlugin(CodeReviewDetail, { sessionId: 's1', fingerprints: [] });
    expect(all.error).toBeUndefined();
    expect(all.html).toContain('data-testid="code-review-detail"');
    expect(all.html).not.toContain('data-testid="code-review-sheet"');
    expect(all.includes('console.log left in production code.')).toBe(true);

    const filtered = renderPlugin(CodeReviewDetail, {
      sessionId: 's1',
      escalationId: 'esc-1',
      fingerprints: ['src/b.ts:no-any-type#def'],
    });
    expect(filtered.error).toBeUndefined();
    expect(filtered.html).toContain('data-testid="code-review-detail"');
    expect(filtered.includes('Explicit any on result.')).toBe(true);
    expect(filtered.includes('console.log left in production code.')).toBe(false);
    expect(filtered.includes('Warnings 0')).toBe(true);
    expect(filtered.includes('Errors 1')).toBe(true);
  });
});
