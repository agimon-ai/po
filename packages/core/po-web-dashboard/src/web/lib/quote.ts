/** Markdown blockquote of message text: each line prefixed, blank lines kept as a bare marker. */
export function quoteBlock(text: string): string {
  const transcript = text.trim().replace(/\r\n?/g, '\n');
  if (transcript === '') return '';
  return transcript
    .split('\n')
    .map((line) => (line === '' ? '>' : `> ${line}`))
    .join('\n');
}

/** The draft with the quote appended after a blank line, ending ready for an instruction. Unchanged when nothing to quote. */
export function formatQuotedDraft(draft: string, text: string): string {
  const quote = quoteBlock(text);
  if (quote === '') return draft;
  const separator = draft === '' ? '' : draft.endsWith('\n\n') ? '' : draft.endsWith('\n') ? '\n' : '\n\n';
  return `${draft}${separator}${quote}\n\n`;
}
