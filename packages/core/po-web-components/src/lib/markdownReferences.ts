/**
 * `@scheme:value` references in prose, such as `@session:git`, as links a Markdown renderer can draw
 * its own way. A reference starts the text or follows whitespace, like a file `@` mention, and sheds
 * the punctuation a sentence hangs on it. Code and existing links are left alone.
 */
const REFERENCE = /(^|\s)@([a-z][a-z0-9+.-]*:[^\s@]+)/giu;
const TRAILING_PUNCTUATION = /[.,;:!?)\]]+$/u;
const EXACT_REFERENCE = /^@([a-z][a-z0-9+.-]*:[^\s@]+)$/iu;

/** The link url a reference becomes; the renderer recognises it by this prefix. */
export const REFERENCE_URL_PREFIX = 'po-reference:';

interface MarkdownNode {
  type: string;
  value?: string;
  url?: string;
  children?: MarkdownNode[];
}

function splitReferences(value: string): MarkdownNode[] | undefined {
  const parts: MarkdownNode[] = [];
  let last = 0;
  for (const match of value.matchAll(REFERENCE)) {
    const reference = (match[2] ?? '').replace(TRAILING_PUNCTUATION, '');
    if (reference.endsWith(':')) continue;
    const start = match.index + (match[1] ?? '').length;
    if (start > last) parts.push({ type: 'text', value: value.slice(last, start) });
    parts.push({
      type: 'link',
      url: REFERENCE_URL_PREFIX + encodeURIComponent(reference),
      children: [{ type: 'text', value: `@${reference}` }],
    });
    last = start + 1 + reference.length;
  }
  if (parts.length === 0) return undefined;
  if (last < value.length) parts.push({ type: 'text', value: value.slice(last) });
  return parts;
}

function linkReferences(node: MarkdownNode): void {
  if (node.children === undefined || node.type === 'link' || node.type === 'linkReference') return;
  node.children = node.children.flatMap((child) => {
    if (child.type === 'text' && child.value !== undefined) return splitReferences(child.value) ?? [child];
    linkReferences(child);
    return [child];
  });
}

/** A remark plugin: each `@scheme:value` in prose becomes a link to `po-reference:<value>`. */
export function remarkReferences() {
  return (tree: MarkdownNode): void => linkReferences(tree);
}

/**
 * The reference an inline code span is, when the span is exactly one reference as prose would read
 * it, such as `@artifact:plan.md`. Trailing punctuation or any other text keeps it code.
 */
export function exactReference(text: string): string | undefined {
  const reference = EXACT_REFERENCE.exec(text)?.[1];
  return reference === undefined || TRAILING_PUNCTUATION.test(reference) ? undefined : reference;
}

/** The reference a link carries, or undefined for any other link. */
export function referenceFromUrl(url: string | undefined): string | undefined {
  if (url === undefined || !url.startsWith(REFERENCE_URL_PREFIX)) return undefined;
  try {
    return decodeURIComponent(url.slice(REFERENCE_URL_PREFIX.length));
  } catch {
    return undefined;
  }
}
