import { describe, expect, it } from 'vitest';

import { authorKindForPath, isMermaidPath, structuredFormat } from '../../src/types/authorKind';

describe('Author document kinds', () => {
  it.each([
    ['notes.txt', 'text'],
    ['workflows/blog/run-1/engine.log', 'text'],
    ['workflows/blog/run-1/steps.ndjson', 'text'],
    ['trace.jsonl', 'text'],
    ['docs/readme.md', 'markdown'],
    ['flow.mmd', 'markdown'],
    ['deck.slides.md', 'slides'],
    ['table.csv', 'csv'],
    ['deck.pptx', 'pptx'],
    ['book.xlsx', 'xlsx'],
    ['photo.PNG', 'image'],
    ['clip.mp4', 'video'],
    ['paper.pdf', 'pdf'],
    ['a.stories.tsx', 'story-preview'],
    ['page.html', 'html'],
    ['archive.zip', 'opaque'],
  ])('reads %s as %s', (path, kind) => {
    expect(authorKindForPath(path)).toBe(kind);
  });

  it('names Mermaid sources and structured formats', () => {
    expect(isMermaidPath('a.mermaid')).toBe(true);
    expect(isMermaidPath('a.md')).toBe(false);
    expect(structuredFormat('x.slides.md')).toBe('markdown-slides');
    expect(structuredFormat('x.md')).toBeUndefined();
  });
});
