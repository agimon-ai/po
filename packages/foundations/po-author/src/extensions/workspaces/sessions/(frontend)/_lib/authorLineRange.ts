/** The source range of a 1-based line (from its column when given), or undefined past the end. */
export function authorLineRange(
  source: string,
  line: number,
  column?: number,
): { from: number; to: number } | undefined {
  if (!Number.isInteger(line) || line < 1) return undefined;
  let start = 0;
  for (let current = 1; current < line; current += 1) {
    const next = source.indexOf('\n', start);
    if (next === -1) return undefined;
    start = next + 1;
  }
  const end = source.indexOf('\n', start);
  const to = end === -1 ? source.length : end;
  const from = column === undefined || column < 1 ? start : Math.min(start + column - 1, to);
  return { from, to };
}

/** Splits a trailing `:line` or `:line:column` off a linked path. */
export function splitAuthorLine(path: string): { path: string; reveal?: { line: number; column?: number } } {
  const match = /:(\d+)(?::(\d+))?$/.exec(path);
  if (match === null) return { path };
  if (Number(match[1]) < 1) return { path: path.slice(0, match.index) };
  return {
    path: path.slice(0, match.index),
    reveal: { line: Number(match[1]), ...(match[2] === undefined ? {} : { column: Number(match[2]) }) },
  };
}
