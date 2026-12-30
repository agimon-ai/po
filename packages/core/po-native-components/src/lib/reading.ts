import type { MarkdownInline } from './markdown';

export const READING = {
  parts: 3,
  characters: 640,
  lines: 12,
  rows: 10,
  columns: 4,
  cell: 160,
  hashlines: 12,
} as const;

/** UTF-16 budgets never leave a dangling high surrogate. */
export function readingPrefix(text: string, limit: number): string {
  let end = Math.min(text.length, limit);
  const last = text.charCodeAt(end - 1);
  if (end < text.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** Slice presentation nodes, never Markdown source or link/image destinations. */
export function inlinePrefix(nodes: readonly MarkdownInline[], limit: number): MarkdownInline[] {
  let remaining = limit;
  const visit = (items: readonly MarkdownInline[]): MarkdownInline[] => {
    const result: MarkdownInline[] = [];
    for (const node of items) {
      if (remaining <= 0) break;
      if ('children' in node) {
        result.push({ ...node, children: visit(node.children) });
      } else if (node.type === 'image') {
        result.push(node);
        remaining -= 1;
      } else {
        const text = readingPrefix(node.text, remaining);
        result.push(
          node.type === 'code' && text !== node.text
            ? { ...node, text, originalText: node.originalText ?? node.text }
            : { ...node, text },
        );
        remaining -= node.text.length;
      }
    }
    return result;
  };
  return visit(nodes);
}

export function inlineLength(nodes: readonly MarkdownInline[]): number {
  return nodes.reduce(
    (sum, node) =>
      sum + ('children' in node ? inlineLength(node.children) : node.type === 'image' ? 1 : node.text.length),
    0,
  );
}

export function codePrefix(text: string, page: number): string {
  const prefix = readingPrefix(text, READING.characters * page);
  const lines = prefix.split('\n');
  return lines.length <= READING.lines * page ? prefix : lines.slice(0, READING.lines * page).join('\n');
}
