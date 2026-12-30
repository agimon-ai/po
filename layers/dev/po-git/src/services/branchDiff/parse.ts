import type { GitDiffHunk, GitDiffRow } from '../../types/gitReview';

/** The hunks of a unified diff, numbering each row by the file it lives in. */
export function parseUnifiedDiff(diff: string): { hunks: GitDiffHunk[]; binary: boolean; rows: number } {
  const hunks: GitDiffHunk[] = [];
  let current: GitDiffHunk | undefined;
  let oldLine = 0;
  let newLine = 0;
  let rows = 0;
  let binary = false;
  for (const line of diff.split('\n')) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line);
    if (header !== null) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      current = { start: newLine, rows: [] };
      hunks.push(current);
      continue;
    }
    if (current === undefined) {
      if (line.startsWith('Binary files ') || line === 'GIT binary patch') binary = true;
      continue;
    }
    const marker = line[0];
    let row: GitDiffRow | undefined;
    if (marker === ' ') row = { marker: ' ', line: newLine, content: line.slice(1) };
    else if (marker === '-') row = { marker: '-', line: oldLine, content: line.slice(1) };
    else if (marker === '+') row = { marker: '+' as const, line: newLine, content: line.slice(1) };
    // `\ No newline at end of file` and the trailing empty split are not rows.
    if (row === undefined) continue;
    if (marker !== '+') oldLine += 1;
    if (marker !== '-') newLine += 1;
    current.rows.push(row);
    rows += 1;
  }
  return { hunks, binary, rows };
}
