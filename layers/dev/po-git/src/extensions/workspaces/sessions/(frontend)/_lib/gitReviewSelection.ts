import type { GitDiffRow } from '../../../../../types/gitReview';

export interface GitLineRange {
  side: 'old' | 'new';
  startLine: number;
  endLine: number;
}

/** A different side starts a fresh selection. The second same-side tap completes it. */
export function selectReviewLine(
  anchor: GitLineRange | undefined,
  row: GitDiffRow,
): { range: GitLineRange; complete: boolean } {
  const side = row.marker === '-' ? 'old' : 'new';
  if (!anchor || anchor.side !== side) {
    return { range: { side, startLine: row.line, endLine: row.line }, complete: false };
  }
  return {
    range: { side, startLine: Math.min(anchor.startLine, row.line), endLine: Math.max(anchor.startLine, row.line) },
    complete: true,
  };
}

export function reviewRangeRows(rows: readonly GitDiffRow[], range: GitLineRange): GitDiffRow[] {
  return rows.filter(
    (row) =>
      (row.marker === '-' ? 'old' : 'new') === range.side && row.line >= range.startLine && row.line <= range.endLine,
  );
}
