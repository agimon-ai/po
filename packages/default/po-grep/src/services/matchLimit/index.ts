/**
 * Keeps at most `limit` matching lines, and every context line around them.
 *
 * A context line carries no `:<line>:` marker, which is what separates it from
 * a match, so trimming by line count alone would drop the context ripgrep was
 * asked for.
 */
export function limitMatches(output: string, limit: number | undefined): string {
  if (limit === undefined) return output.trimEnd();
  let matches = 0;
  const selected: string[] = [];
  for (const line of output.trimEnd().split('\n')) {
    if (/:(\d+):/u.test(line)) {
      matches++;
      if (matches > limit) continue;
    }
    selected.push(line);
  }
  return selected.join('\n');
}
