type Translate = (key: string, fallback: string) => string;

export type AuthorMarkdownFormat = 'bold' | 'heading' | 'link' | 'list';

export function authorMarkdownFormats(
  t: Translate,
): readonly { format: AuthorMarkdownFormat; label: string; glyph: string }[] {
  return [
    { format: 'bold', label: t('author.ui.bold', 'Bold'), glyph: 'B' },
    { format: 'heading', label: t('author.ui.heading', 'Heading'), glyph: 'H' },
    { format: 'link', label: t('author.ui.link', 'Link'), glyph: '↗' },
    { format: 'list', label: t('author.ui.list', 'List'), glyph: '≡' },
  ];
}

const HEADING = /^#{1,6} /;
const LIST_ITEM = /^(?:[-*+]|\d+[.)]) /;

export interface AuthorMarkdownEdit {
  from: number;
  to: number;
  insert: string;
  /** What to select after the edit: the wrapped text, or the URL placeholder of a link. */
  select: { from: number; to: number };
}

/**
 * One formatting edit for the selected source range. Bold, Heading and List toggle off when already applied;
 * Heading and List apply to every touched line and replace each other.
 */
export function authorMarkdownFormat(
  content: string,
  from: number,
  to: number,
  format: AuthorMarkdownFormat,
): AuthorMarkdownEdit {
  if (format === 'bold') {
    const selected = content.slice(from, to);
    if (selected.length >= 4 && selected.startsWith('**') && selected.endsWith('**'))
      return { from, to, insert: selected.slice(2, -2), select: { from, to: to - 4 } };
    if (from >= 2 && content.slice(from - 2, from) === '**' && content.slice(to, to + 2) === '**')
      return { from: from - 2, to: to + 2, insert: selected, select: { from: from - 2, to: to - 2 } };
    const text = selected || 'bold text';
    return { from, to, insert: `**${text}**`, select: { from: from + 2, to: from + 2 + text.length } };
  }
  if (format === 'link') {
    const text = content.slice(from, to) || 'link text';
    const url = from + text.length + 3;
    return { from, to, insert: `[${text}](https://)`, select: { from: url, to: url + 'https://'.length } };
  }
  const start = content.lastIndexOf('\n', from - 1) + 1;
  // A selection that ends right after a newline does not touch the next line.
  const last = to > from && content[to - 1] === '\n' ? to - 1 : to;
  const lineEnd = content.indexOf('\n', Math.max(last, start));
  const end = lineEnd === -1 ? content.length : lineEnd;
  const own = format === 'heading' ? HEADING : LIST_ITEM;
  const prefix = format === 'heading' ? '## ' : '- ';
  const lines = content.slice(start, end).split('\n');
  const written = lines.filter((line) => line.trim() !== '');
  const remove = written.length > 0 && written.every((line) => own.test(line));
  const insert = lines
    .map((line) =>
      line.trim() === ''
        ? line
        : remove
          ? line.replace(own, '')
          : prefix + line.replace(HEADING, '').replace(LIST_ITEM, ''),
    )
    .join('\n');
  return { from: start, to: end, insert, select: { from: start, to: start + insert.length } };
}

/**
 * Moves a source range through one edit from `before` to `after`. Text typed just outside the range stays
 * outside; text replaced inside it widens the range to the new text, so a note follows the passage it names.
 */
export function rebaseTextRange(
  before: string,
  after: string,
  start: number,
  end: number,
): { start: number; end: number } {
  const limit = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < limit && before[prefix] === after[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < limit - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix])
    suffix += 1;
  const changedEnd = before.length - suffix;
  const delta = after.length - before.length;
  const startAt = start < prefix ? start : start >= changedEnd ? start + delta : prefix;
  const endAt = end <= prefix ? end : end >= changedEnd ? end + delta : after.length - suffix;
  return { start: startAt, end: Math.max(startAt, endAt) };
}

/**
 * Where each rendered text run starts in the Markdown source, searched in reading order.
 * Undefined when a run is blank or not verbatim source (entities, generated labels).
 */
export function locateRenderedRuns(source: string, runs: readonly string[]): readonly (number | undefined)[] {
  let cursor = 0;
  return runs.map((run) => {
    if (run.trim() === '') return undefined;
    const whole = source.indexOf(run, cursor);
    // ponytail: a run whose continuation lines are indented in the source matches on its first line only,
    // so offsets inside it are approximate. Upgrade to a source-position map from the Markdown parser.
    const first = run.trimStart().split('\n')[0]!;
    const at = whole === -1 ? source.indexOf(first, cursor) : whole;
    if (at === -1) return undefined;
    cursor = at + (whole === -1 ? first.length : run.length);
    return at;
  });
}

/** One-based source line of an offset. */
export function authorSourceLine(source: string, offset: number): number {
  return source.slice(0, offset).split('\n').length;
}
