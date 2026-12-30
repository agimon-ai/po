import { describe, expect, it } from 'vitest';

import {
  searchQuery,
  skillBody,
  skillMatches,
  skillPreview,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/skillToolView';

const text = (value: string) => ({ content: [{ type: 'text', text: value }], details: null });

describe('skillToolView', () => {
  it('drops the frontmatter the header already names', () => {
    expect(skillBody('---\nname: x\ndescription: y\n---\n\n# Use X\n')).toBe('# Use X');
    expect(skillBody('# No frontmatter')).toBe('# No frontmatter');
  });

  it('reads matches from the JSON result and survives anything else', () => {
    const matches = skillMatches(
      text(JSON.stringify([{ name: 'a', description: 'b' }, { name: 'c' }, { bogus: 1 }])),
      '',
    );
    expect(matches).toEqual([
      { name: 'a', description: 'b' },
      { name: 'c', description: '' },
    ]);
    expect(skillMatches(text('not json'), '')).toEqual([]);
    expect(skillMatches(text('{"name":"a"}'), '')).toEqual([]);
  });

  it('treats a blank query as listing every skill', () => {
    expect(searchQuery({ query: '  task ' })).toBe('task');
    expect(searchQuery({ query: '   ' })).toBeUndefined();
    expect(searchQuery({})).toBeUndefined();
  });

  it('previews a long skill and never cuts inside a code fence', () => {
    const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index + 1}`);
    expect(skillPreview(lines(5).join('\n'), 12)).toEqual({ text: lines(5).join('\n'), hidden: 0 });
    expect(skillPreview(lines(20).join('\n'), 12)).toEqual({ text: lines(12).join('\n'), hidden: 8 });
    // The fence opens on line 11 and closes on line 14, so the cut backs up to line 10.
    const fenced = [...lines(10), '```ts', 'a', 'b', '```', ...lines(6)].join('\n');
    expect(skillPreview(fenced, 12)).toEqual({ text: lines(10).join('\n'), hidden: 10 });
    // Opening on a fence leaves no safe cut, so the whole body shows.
    const opening = ['```', ...lines(20), '```'].join('\n');
    expect(skillPreview(opening, 12)).toEqual({ text: opening, hidden: 0 });
  });
});
