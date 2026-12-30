import { describe, expect, it } from 'vitest';

import { skillName, splitFrontmatter } from '../../src/exports/resources';

describe('skill parsing helpers', () => {
  it('splits YAML frontmatter from the body', () => {
    expect(splitFrontmatter('---\nname: demo\ndescription: A demo\n---\nBody text\n')).toEqual({
      attributes: { name: 'demo', description: 'A demo' },
      body: 'Body text\n',
    });
  });

  it('rejects a file without frontmatter', () => {
    expect(() => splitFrontmatter('no frontmatter')).toThrow('Resource is missing YAML frontmatter');
  });

  it('prefers the declared name and falls back to the containing directory', () => {
    expect(skillName('/skills/folder/SKILL.md', { name: ' declared ' })).toBe('declared');
    expect(skillName('/skills/folder/SKILL.md', {})).toBe('folder');
    expect(skillName('C:\\skills\\win-folder\\SKILL.md', { name: '' })).toBe('win-folder');
  });

  it('throws when no name can be derived', () => {
    expect(() => skillName('SKILL.md', {})).toThrow('Resource requires a name: SKILL.md');
  });
});
