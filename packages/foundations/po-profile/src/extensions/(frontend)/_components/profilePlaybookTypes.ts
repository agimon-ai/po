export type PlaybookSaveResult = 'saved' | 'conflict' | 'failed';

/** A playbook without its front matter block, which names Po domains and is not prose. */
export function playbookBody(text: string): string {
  return text.replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/u, '').trim();
}
