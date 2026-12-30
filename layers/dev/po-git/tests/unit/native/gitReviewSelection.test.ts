import { describe, expect, it } from 'vitest';

import {
  reviewRangeRows,
  selectReviewLine,
} from '../../../src/extensions/workspaces/sessions/(frontend)/_lib/gitReviewSelection';

describe('native review line selection', () => {
  it('starts on first tap and completes a reversed range on the same side', () => {
    const first = selectReviewLine(undefined, { marker: '+', line: 14, content: 'new' });
    expect(first).toEqual({ range: { side: 'new', startLine: 14, endLine: 14 }, complete: false });
    expect(selectReviewLine(first.range, { marker: ' ', line: 12, content: 'context' })).toEqual({
      range: { side: 'new', startLine: 12, endLine: 14 },
      complete: true,
    });
  });
  it('restarts when changing sides and permits single line comments', () => {
    const first = selectReviewLine(
      { side: 'new', startLine: 13, endLine: 13 },
      { marker: '-', line: 13, content: 'old' },
    );
    expect(first).toEqual({ range: { side: 'old', startLine: 13, endLine: 13 }, complete: false });
    expect(selectReviewLine(first.range, { marker: '-', line: 13, content: 'old' }).complete).toBe(true);
  });
  it('quotes only the selected side including across hunks, never same-number replacements', () => {
    const rows = [
      { marker: '-', line: 13, content: 'old' },
      { marker: '+', line: 13, content: 'new' },
      { marker: ' ', line: 14, content: 'context' },
      { marker: '+', line: 20, content: 'outside' },
    ] as const;
    expect(reviewRangeRows(rows, { side: 'new', startLine: 13, endLine: 14 }).map((row) => row.content)).toEqual([
      'new',
      'context',
    ]);
    expect(reviewRangeRows(rows, { side: 'old', startLine: 13, endLine: 14 }).map((row) => row.content)).toEqual([
      'old',
    ]);
  });
});
