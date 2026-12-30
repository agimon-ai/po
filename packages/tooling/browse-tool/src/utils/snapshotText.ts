/**
 * Snapshot text helpers: smart diff against the previous snapshot and line search.
 *
 * Adapted from playwriter: playwriter/src/diff-utils.ts and playwriter/src/executor.ts.
 */

import { structuredPatch } from 'diff';

export interface SmartDiffResult {
  type: 'diff' | 'full' | 'no-change';
  content: string;
}

/**
 * Diff `newContent` against `oldContent`. Returns the full new content when more than
 * `threshold` of the lines changed or the diff would be longer than the content itself.
 */
export function createSmartDiff(oldContent: string, newContent: string, threshold = 0.5): SmartDiffResult {
  const patch = structuredPatch('snapshot', 'snapshot', oldContent, newContent, 'previous', 'current', {
    context: 3,
  });

  let addedLines = 0;
  let removedLines = 0;
  for (const hunk of patch.hunks) {
    for (const line of hunk.lines) {
      if (line.startsWith('+')) addedLines++;
      else if (line.startsWith('-')) removedLines++;
    }
  }

  if (addedLines === 0 && removedLines === 0) {
    return { type: 'no-change', content: newContent };
  }

  // A replacement counts as both an add and a remove, so use the max to keep the ratio in 0..1.
  const maxLines = Math.max(oldContent.split('\n').length, newContent.split('\n').length, 1);
  const changeRatio = Math.min(Math.max(addedLines, removedLines) / maxLines, 1);

  const diffLines: string[] = ['--- snapshot (previous)', '+++ snapshot (current)'];
  for (const hunk of patch.hunks) {
    diffLines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, ...hunk.lines);
  }
  const diffString = diffLines.join('\n');

  if (changeRatio >= threshold || diffString.length >= newContent.length) {
    return { type: 'full', content: newContent };
  }
  return { type: 'diff', content: diffString };
}

const MAX_SEARCH_MATCHES = 10;
const SEARCH_CONTEXT_LINES = 5;

/** Return up to 10 lines containing `search` (case-insensitive), each with 5 lines of context. */
export function searchSnapshot(snapshot: string, search: string): string {
  const lines = snapshot.split('\n');
  const needle = search.toLowerCase();
  const matchIndices: number[] = [];
  for (let i = 0; i < lines.length && matchIndices.length < MAX_SEARCH_MATCHES; i++) {
    if (lines[i]?.toLowerCase().includes(needle)) matchIndices.push(i);
  }
  if (matchIndices.length === 0) {
    return `No matches found for "${search}"`;
  }

  const included = new Set<number>();
  for (const idx of matchIndices) {
    const end = Math.min(lines.length - 1, idx + SEARCH_CONTEXT_LINES);
    for (let i = Math.max(0, idx - SEARCH_CONTEXT_LINES); i <= end; i++) included.add(i);
  }

  const sorted = [...included].sort((a, b) => a - b);
  const result: string[] = [];
  sorted.forEach((lineIdx, i) => {
    if (i > 0 && sorted[i - 1] !== lineIdx - 1) result.push('---');
    result.push(lines[lineIdx] ?? '');
  });
  return result.join('\n');
}
