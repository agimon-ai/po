import { describe, expect, it } from 'vitest';

import { createPoIgnoreMatcher, filterPoIgnoredFiles } from '../../../src/services/poIgnore';
import type { FilesItemView } from '../../../src/types/webFiles';

function item(relPath: string): FilesItemView {
  return { path: `/work/${relPath}`, relPath, tool: 'edit', at: 1, count: 1, diffable: true };
}

describe('filterPoIgnoredFiles', () => {
  it('leaves the ordered list unchanged for empty rules, comments, and blank lines', () => {
    const items = [item('new.ts'), item('older.ts')];
    expect(filterPoIgnoredFiles(items, '')).toBe(items);
    expect(filterPoIgnoredFiles(items, '  \n\t')).toBe(items);
    expect(filterPoIgnoredFiles(items, '# generated files\n\n')).toEqual(items);
  });

  it('applies file, directory, and ordered negation rules', () => {
    const items = [item('generated.log'), item('dist/nested/a.ts'), item('keep.log'), item('src/a.ts')];
    expect(filterPoIgnoredFiles(items, '*.log\n!keep.log\ndist/\n').map((row) => row.relPath)).toEqual([
      'keep.log',
      'src/a.ts',
    ]);
  });

  it('normalizes Windows separators before matching', () => {
    const items = [item('src\\generated\\a.ts'), item('src\\kept.ts')];
    expect(filterPoIgnoredFiles(items, 'src/generated/\n').map((row) => row.relPath)).toEqual(['src\\kept.ts']);
  });

  it('keeps candidates outside the working directory or invalid for matching', () => {
    const items = [item('../outside.log'), item('/absolute.log'), item('bad\0name.log'), item('inside.log')];
    expect(filterPoIgnoredFiles(items, '*.log\n').map((row) => row.relPath)).toEqual([
      '../outside.log',
      '/absolute.log',
      'bad\0name.log',
    ]);
  });

  it('returns the original list when matcher setup fails unexpectedly', () => {
    const items = [item('generated.log')];
    expect(filterPoIgnoredFiles(items, null as unknown as string)).toBe(items);
  });
});

describe('createPoIgnoreMatcher', () => {
  it('answers nothing when there are no rules to apply', () => {
    // Two callers share this, so "no rules" has to be one answer, not two.
    expect(createPoIgnoreMatcher('')).toBeUndefined();
    expect(createPoIgnoreMatcher('  \n\t')).toBeUndefined();
    expect(createPoIgnoreMatcher(null as unknown as string)).toBeUndefined();
  });

  it('matches the same rules the list filter applies', () => {
    const ignored = createPoIgnoreMatcher('*.log\n!keep.log\ndist/\n');
    expect(ignored).toBeDefined();
    expect(ignored?.('generated.log')).toBe(true);
    expect(ignored?.('dist/nested/a.ts')).toBe(true);
    expect(ignored?.('keep.log')).toBe(false);
    expect(ignored?.('src/a.ts')).toBe(false);
  });

  it('keeps a path it cannot safely match', () => {
    const ignored = createPoIgnoreMatcher('*.log\n');
    // Escaping the project is a reason to stay visible, not to disappear.
    expect(ignored?.('../outside.log')).toBe(false);
    expect(ignored?.('/absolute.log')).toBe(false);
    expect(ignored?.('bad\0name.log')).toBe(false);
  });
});
