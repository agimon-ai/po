/*
 * A small Markdown parser for native message text: the subset an assistant
 * reply uses, parsed to plain data so the renderer and the tests share one
 * shape. Kept free of React Native so a unit test can run it in Node.
 *
 * Blocks: ATX headings, paragraphs, bullet and numbered lists, fenced code
 * (an unclosed fence runs to the end, so a streaming reply shows its code
 * before the closing fence arrives), thematic breaks, blockquotes and GFM
 * tables. HTML blocks are dropped, as the web renderer drops raw HTML.
 * Inline: code spans, bold, italic, links, images, `@scheme:value` references
 * (as links to `po-reference:<value>`, like the web's), bare and `<...>`
 * http(s) links (as GFM autolinks them) and backslash escapes.
 * A line break inside a paragraph is a space unless the line ends in two
 * spaces or a backslash, as CommonMark reads it.
 *
 * ponytail: no nested lists, setext headings or lazy quote continuation yet;
 * their source falls through as paragraph text, so nothing is lost.
 */

export type MarkdownInline =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string; originalText?: string }
  | { type: 'strong'; children: MarkdownInline[] }
  | { type: 'em'; children: MarkdownInline[] }
  | { type: 'link'; href: string; children: MarkdownInline[] }
  | { type: 'image'; src: string; alt: string };

export type MarkdownHeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

export type MarkdownBlock =
  | { type: 'heading'; level: MarkdownHeadingLevel; children: MarkdownInline[] }
  | { type: 'paragraph'; children: MarkdownInline[] }
  | { type: 'list'; ordered: boolean; start: number; items: MarkdownInline[][] }
  | { type: 'code'; language: string | undefined; text: string }
  | { type: 'rule' }
  | { type: 'quote'; children: MarkdownBlock[] }
  | { type: 'table'; header: MarkdownInline[][]; rows: MarkdownInline[][][] };

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*([^\s`]*)/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const BULLET_ITEM = /^ {0,3}[-*+][ \t]+(.*)$/;
const ORDERED_ITEM = /^ {0,3}(\d{1,9})[.)][ \t]+(.*)$/;
const INDENTED = /^[ \t]+\S/;
const QUOTE = /^ {0,3}> ?(.*)$/;
const TABLE_DIVIDER = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const HTML_COMMENT = /^ {0,3}<!--/;
/** CommonMark's block-level tag names, plus the picture and image markup READMEs open with. */
const HTML_BLOCK =
  /^ {0,3}<\/?(?:address|article|aside|blockquote|center|details|div|dl|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|picture|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)(?=[\s/>]|$)/i;
/** Any other tag standing alone on its line, such as `<img ...>` or `<br>`. */
const HTML_TAG_LINE = /^ {0,3}<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>[ \t]*$/;
const HARD_BREAK = /(?: {2,}|\\)$/;
const ESCAPABLE = /[!-/:-@[-`{-~]/;
const WORD_CHAR = /[\p{L}\p{N}]/u;
/** `@session:git` and the like, read where an `@` starts the text or follows whitespace. */
const REFERENCE_AT = /@([a-z][a-z0-9+.-]*:[^\s@]+)/iuy;
const TRAILING_PUNCTUATION = /[.,;:!?)\]]+$/u;
const BARE_URL = /https?:\/\/[^\s<>]+/iuy;
const URL_TRAILING = /[.,;:!?'"*_~]$/u;
/** The href a reference link carries; the renderer recognises it by this prefix. */
export const REFERENCE_HREF_PREFIX = 'po-reference:';

/** An http(s) address with a host and no credentials, normalised; anything else is undefined. */
export function webHref(raw: string): string | undefined {
  if (!/^https?:\/\//iu.test(raw)) return undefined;
  try {
    const url = new URL(raw);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !url.host || url.username || url.password)
      return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

function count(text: string, char: string): number {
  return text.split(char).length - 1;
}

/**
 * A bare http(s) URL starting at `start`, without the trailing punctuation that ends a sentence.
 * A closing bracket stays only while it balances one inside the URL, so `wiki/A_(b)` keeps it.
 */
function readBareUrl(source: string, start: number): { text: string; href: string; end: number } | undefined {
  BARE_URL.lastIndex = start;
  let text = BARE_URL.exec(source)?.[0];
  if (text === undefined) return undefined;
  for (;;) {
    if (URL_TRAILING.test(text)) text = text.slice(0, -1);
    else if (text.endsWith(')') && count(text, ')') > count(text, '(')) text = text.slice(0, -1);
    else if (text.endsWith(']') && count(text, ']') > count(text, '[')) text = text.slice(0, -1);
    else break;
  }
  const href = webHref(text);
  return href === undefined ? undefined : { text, href, end: start + text.length };
}

/** Where a bare URL may begin: the start, or after anything but a letter or digit. */
function urlStarts(source: string, index: number): boolean {
  const char = source[index];
  return (char === 'h' || char === 'H') && (index === 0 || !WORD_CHAR.test(source[index - 1]!));
}

/** The `@scheme:value` reference an `@` at `index` starts, without the punctuation a sentence hangs on it. */
function referenceAt(source: string, index: number): string | undefined {
  if (source[index] !== '@' || (index > 0 && !/\s/u.test(source[index - 1]!))) return undefined;
  REFERENCE_AT.lastIndex = index;
  const reference = REFERENCE_AT.exec(source)?.[1]?.replace(TRAILING_PUNCTUATION, '');
  return reference === undefined || reference === '' || reference.endsWith(':') ? undefined : reference;
}

/** The reference a code span is, when the span is exactly one reference as prose would read it. */
export function exactReference(text: string): string | undefined {
  const reference = referenceAt(text, 0);
  return reference !== undefined && reference.length + 1 === text.length ? reference : undefined;
}

/**
 * Plain text cut into runs, bare http(s) links and `@scheme:value` references (`scheme:value`, as
 * Markdown hands them to its host), for text that is not Markdown.
 */
export function splitWebLinks(text: string): Array<{ text: string; href?: string; reference?: string }> {
  if (text.length > MAX_PARSE_CHARACTERS) return [{ text }];
  const parts: Array<{ text: string; href?: string; reference?: string }> = [];
  let from = 0;
  for (let index = 0; index < text.length; index += 1) {
    const reference = referenceAt(text, index);
    if (reference !== undefined) {
      if (index > from) parts.push({ text: text.slice(from, index) });
      parts.push({ text: `@${reference}`, reference });
      from = index + 1 + reference.length;
      index = from - 1;
      continue;
    }
    if (!urlStarts(text, index)) continue;
    const url = readBareUrl(text, index);
    if (url === undefined) continue;
    if (index > from) parts.push({ text: text.slice(from, index) });
    parts.push({ text: url.text, href: url.href });
    from = url.end;
    index = url.end - 1;
  }
  if (from < text.length) parts.push({ text: text.slice(from) });
  return parts;
}

// ponytail: expensive documents stay literal. A linear parser can lift these ceilings later.
const MAX_PARSE_CHARACTERS = 100_000;
const MAX_PARSE_WORK = 250_000;
const MAX_PARSE_DEPTH = 32;
const PARSE_LIMIT = new Error('Markdown parsing limit reached.');
type ParseBudget = { remaining: number };

function spend(budget: ParseBudget, work: number): void {
  budget.remaining -= work;
  if (budget.remaining < 0) throw PARSE_LIMIT;
}

function isBlank(line: string): boolean {
  return line.trim() === '';
}

/** Joins a paragraph's lines: a space between them, or a line break after two spaces or a backslash. */
function joinLines(lines: readonly string[]): string {
  return lines
    .map((line, index) => {
      const current = index === 0 ? line : line.trimStart();
      if (index === lines.length - 1) return current;
      return `${current.replace(/(?: {2,}|\\|[ \t]+)$/u, '')}${HARD_BREAK.test(current) ? '\n' : ' '}`;
    })
    .join('');
}

/** A table row's cells: outer pipes dropped, split on unescaped pipes, `\|` read as a pipe. */
function tableCells(line: string): string[] {
  let row = line.trim();
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
  const cells: string[] = [];
  let cell = '';
  for (let index = 0; index < row.length; index += 1) {
    const char = row[index]!;
    if (char === '\\' && row[index + 1] === '|') {
      cell += '|';
      index += 1;
    } else if (char === '|') {
      cells.push(cell.trim());
      cell = '';
    } else cell += char;
  }
  cells.push(cell.trim());
  return cells;
}

/** Parses a Markdown document into blocks. */
export function parseMarkdown(source: string): MarkdownBlock[] {
  if (source.length <= MAX_PARSE_CHARACTERS) {
    try {
      return parseBlocks(source, { remaining: MAX_PARSE_WORK }, 0);
    } catch (error) {
      if (error !== PARSE_LIMIT) throw error;
    }
  }
  return [{ type: 'paragraph', children: [{ type: 'text', text: source }] }];
}

function parseBlocks(source: string, budget: ParseBudget, depth: number): MarkdownBlock[] {
  if (depth > MAX_PARSE_DEPTH) throw PARSE_LIMIT;
  spend(budget, source.length + 1);
  const inline = (text: string) => parseInlineNodes(text, budget, depth + 1);
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let paragraph: string[] = [];
  let list: { ordered: boolean; start: number; items: string[][] } | undefined;

  const flushParagraph = () => {
    if (paragraph.length > 0) blocks.push({ type: 'paragraph', children: inline(joinLines(paragraph)) });
    paragraph = [];
  };
  const flushList = () => {
    if (list !== undefined)
      blocks.push({
        type: 'list',
        ordered: list.ordered,
        start: list.start,
        items: list.items.map((item) => inline(joinLines(item))),
      });
    list = undefined;
  };
  const flush = () => {
    flushParagraph();
    flushList();
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;

    const fence = FENCE_OPEN.exec(line);
    if (fence !== null) {
      flush();
      const marker = fence[1]!;
      const close = new RegExp(`^ {0,3}${marker[0] === '`' ? '`' : '~'}{${marker.length},}[ \\t]*$`);
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !close.test(lines[index]!)) {
        body.push(lines[index]!);
        index += 1;
      }
      const language = fence[2] === undefined || fence[2] === '' ? undefined : fence[2];
      blocks.push({ type: 'code', language, text: body.join('\n') });
      continue;
    }

    if (isBlank(line)) {
      flush();
      continue;
    }

    // Raw HTML is left out, as on the web; a paragraph keeps any tag that appears inside it.
    if (paragraph.length === 0 && HTML_COMMENT.test(line)) {
      flush();
      while (index < lines.length && !lines[index]!.includes('-->')) index += 1;
      continue;
    }
    if (paragraph.length === 0 && (HTML_BLOCK.test(line) || HTML_TAG_LINE.test(line))) {
      flush();
      while (index + 1 < lines.length && !isBlank(lines[index + 1]!)) index += 1;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      flush();
      const level = heading[1]!.length as MarkdownHeadingLevel;
      blocks.push({ type: 'heading', level, children: inline(heading[2] ?? '') });
      continue;
    }

    if (RULE.test(line)) {
      flush();
      blocks.push({ type: 'rule' });
      continue;
    }

    if (QUOTE.test(line)) {
      flush();
      const quoted: string[] = [];
      while (index < lines.length && QUOTE.test(lines[index]!)) {
        quoted.push(QUOTE.exec(lines[index]!)![1]!);
        index += 1;
      }
      index -= 1;
      blocks.push({ type: 'quote', children: parseBlocks(quoted.join('\n'), budget, depth + 1) });
      continue;
    }

    const divider = lines[index + 1];
    if (line.includes('|') && divider !== undefined && divider.includes('|') && TABLE_DIVIDER.test(divider)) {
      const header = tableCells(line);
      if (header.length === tableCells(divider).length) {
        flush();
        index += 2;
        const rows: MarkdownInline[][][] = [];
        while (index < lines.length && !isBlank(lines[index]!) && lines[index]!.includes('|')) {
          const cells = tableCells(lines[index]!);
          rows.push(header.map((_, column) => inline(cells[column] ?? '')));
          index += 1;
        }
        index -= 1;
        blocks.push({ type: 'table', header: header.map((cell) => inline(cell)), rows });
        continue;
      }
    }
    const bullet = BULLET_ITEM.exec(line);
    const ordered = bullet === null ? ORDERED_ITEM.exec(line) : null;
    if (bullet !== null || ordered !== null) {
      flushParagraph();
      const isOrdered = ordered !== null;
      if (list === undefined || list.ordered !== isOrdered) {
        flushList();
        list = { ordered: isOrdered, start: isOrdered ? Number(ordered[1]) : 1, items: [] };
      }
      list.items.push([isOrdered ? ordered[2]! : bullet![1]!]);
      continue;
    }

    if (list !== undefined && INDENTED.test(line)) {
      list.items.at(-1)!.push(line.trim());
      continue;
    }

    flushList();
    paragraph.push(line);
  }
  flush();
  return blocks;
}

/** Parses one run of inline Markdown. */
export function parseInline(source: string): MarkdownInline[] {
  if (source.length <= MAX_PARSE_CHARACTERS) {
    try {
      return parseInlineNodes(source, { remaining: MAX_PARSE_WORK }, 0);
    } catch (error) {
      if (error !== PARSE_LIMIT) throw error;
    }
  }
  return [{ type: 'text', text: source }];
}

/** `autolink` is off inside a link's label, so a URL there never nests a link in a link. */
function parseInlineNodes(source: string, budget: ParseBudget, depth: number, autolink = true): MarkdownInline[] {
  if (depth > MAX_PARSE_DEPTH) throw PARSE_LIMIT;
  spend(budget, source.length + 1);
  const nodes: MarkdownInline[] = [];
  let text = '';
  const pushText = (value: string) => {
    text += value;
  };
  const pushNode = (node: MarkdownInline) => {
    if (text !== '') nodes.push({ type: 'text', text });
    text = '';
    nodes.push(node);
  };

  let index = 0;
  while (index < source.length) {
    spend(budget, 1);
    const char = source[index]!;

    if (char === '\\' && index + 1 < source.length && ESCAPABLE.test(source[index + 1]!)) {
      pushText(source[index + 1]!);
      index += 2;
      continue;
    }

    if (char === '`') {
      const span = readCodeSpan(source, index, budget);
      if (span !== undefined) {
        pushNode({ type: 'code', text: span.text });
        index = span.end;
        continue;
      }
      const run = /^`+/.exec(source.slice(index))![0];
      pushText(run);
      index += run.length;
      continue;
    }

    if (char === '!' && source[index + 1] === '[') {
      const image = readLink(source, index + 1, budget);
      if (image !== undefined) {
        pushNode({ type: 'image', src: image.href, alt: image.label });
        index = image.end;
        continue;
      }
    }

    if (char === '[') {
      const link = readLink(source, index, budget);
      if (link !== undefined) {
        pushNode({ type: 'link', href: link.href, children: parseInlineNodes(link.label, budget, depth + 1, false) });
        index = link.end;
        continue;
      }
    }

    if ((char === '*' || char === '_') && source[index + 1] === char) {
      const strong = readDelimited(source, index, char.repeat(2), budget);
      if (strong !== undefined) {
        pushNode({ type: 'strong', children: parseInlineNodes(strong.inner, budget, depth + 1, autolink) });
        index = strong.end;
        continue;
      }
      pushText(char.repeat(2));
      index += 2;
      continue;
    }

    if (char === '*' || char === '_') {
      const em = readDelimited(source, index, char, budget);
      if (em !== undefined) {
        pushNode({ type: 'em', children: parseInlineNodes(em.inner, budget, depth + 1, autolink) });
        index = em.end;
        continue;
      }
    }

    if (autolink && char === '<') {
      const url = readBareUrl(source, index + 1);
      if (url !== undefined && source[url.end] === '>') {
        spend(budget, url.text.length);
        pushNode({ type: 'link', href: url.href, children: [{ type: 'text', text: url.text }] });
        index = url.end + 1;
        continue;
      }
    }

    if (autolink && urlStarts(source, index)) {
      const url = readBareUrl(source, index);
      if (url !== undefined) {
        spend(budget, url.text.length);
        pushNode({ type: 'link', href: url.href, children: [{ type: 'text', text: url.text }] });
        index = url.end;
        continue;
      }
    }
    const reference = referenceAt(source, index);
    if (reference !== undefined) {
      spend(budget, reference.length);
      pushNode({
        type: 'link',
        href: REFERENCE_HREF_PREFIX + encodeURIComponent(reference),
        children: [{ type: 'text', text: `@${reference}` }],
      });
      index += 1 + reference.length;
      continue;
    }

    pushText(char);
    index += 1;
  }
  if (text !== '') nodes.push({ type: 'text', text });
  return nodes;
}

/** A code span opened by the backtick run at `start`, closed by a run of the same length. */
function readCodeSpan(source: string, start: number, budget: ParseBudget): { text: string; end: number } | undefined {
  const run = /^`+/.exec(source.slice(start))![0];
  let search = start + run.length;
  while (search < source.length) {
    const found = source.indexOf(run, search);
    spend(budget, (found === -1 ? source.length : found + run.length) - search);
    if (found === -1) return undefined;
    const after = found + run.length;
    // A longer run is not the closer; skip past all of it.
    if (source[after] === '`' || source[found - 1] === '`') {
      search = after;
      while (source[search] === '`') search += 1;
      continue;
    }
    let text = source.slice(start + run.length, found).replace(/\n/g, ' ');
    if (text.length > 2 && text.startsWith(' ') && text.endsWith(' ') && text.trim() !== '') text = text.slice(1, -1);
    return { text, end: after };
  }
  return undefined;
}

/** `[label](href)` starting at the bracket; brackets in the label may nest. */
function readLink(
  source: string,
  start: number,
  budget: ParseBudget,
): { label: string; href: string; end: number } | undefined {
  let depth = 0;
  let close = -1;
  for (let index = start; index < source.length; index += 1) {
    spend(budget, 1);
    const char = source[index];
    if (char === '\\') {
      index += 1;
      continue;
    }
    if (char === '[') depth += 1;
    if (char === ']') {
      depth -= 1;
      if (depth === 0) {
        close = index;
        break;
      }
    }
  }
  if (close === -1 || source[close + 1] !== '(') return undefined;
  let index = close + 2;
  const skipSpace = () => {
    while (index < source.length && /\s/.test(source[index]!)) {
      spend(budget, 1);
      index += 1;
    }
  };
  skipSpace();
  if (source[index] === '<') index += 1;
  const hrefStart = index;
  while (index < source.length && !/[\s()<>]/.test(source[index]!)) {
    spend(budget, 1);
    index += 1;
  }
  const href = source.slice(hrefStart, index);
  if (source[index] === '>') index += 1;
  const beforeSpace = index;
  skipSpace();
  if (index > beforeSpace && source[index] === '"') {
    index += 1;
    while (index < source.length && source[index] !== '"') {
      spend(budget, 1);
      index += 1;
    }
    if (source[index] !== '"') return undefined;
    index += 1;
    skipSpace();
  }
  if (source[index] !== ')') return undefined;
  return { label: source.slice(start + 1, close), href, end: index + 1 };
}

/**
 * Emphasis opened by `delimiter` at `start`: the inner text may not begin or
 * end with a space, and an underscore only counts at a word boundary, so
 * `snake_case_name` stays text.
 */
function readDelimited(
  source: string,
  start: number,
  delimiter: string,
  budget: ParseBudget,
): { inner: string; end: number } | undefined {
  const underscore = delimiter[0] === '_';
  if (underscore && start > 0 && WORD_CHAR.test(source[start - 1]!)) return undefined;
  const open = start + delimiter.length;
  if (open >= source.length || /\s/.test(source[open]!)) return undefined;
  let search = open;
  while (search < source.length) {
    const found = source.indexOf(delimiter, search);
    spend(budget, (found === -1 ? source.length : found + delimiter.length) - search);
    if (found === -1) return undefined;
    const end = found + delimiter.length;
    const single = delimiter.length === 1;
    // A single delimiter skips over a double one (`*a **b** c*`), which belongs to nested bold.
    if (single && source[end] === delimiter) {
      search = end + 1;
      continue;
    }
    const inner = source.slice(open, found);
    const boundaryOk = !underscore || end >= source.length || !WORD_CHAR.test(source[end]!);
    if (inner !== '' && !/\s/.test(inner[inner.length - 1]!) && boundaryOk) return { inner, end };
    search = found + 1;
  }
  return undefined;
}
