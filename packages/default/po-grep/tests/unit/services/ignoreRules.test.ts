import { describe, expect, it } from 'vitest';

import { addIgnoreDirectory, EMPTY_IGNORE, isIgnored } from '../../../src/services/ignoreRules';

describe('ignore rules', () => {
  it('ignores what a rule names, relative to the directory that holds the file', () => {
    const state = addIgnoreDirectory(EMPTY_IGNORE, '/repo', { ignore: '*.tmp\n/top\n' }, false);
    expect(isIgnored(state, '/repo/a.tmp', false)).toBe(true);
    expect(isIgnored(state, '/repo/deep/a.tmp', false)).toBe(true);
    expect(isIgnored(state, '/repo/top', false)).toBe(true);
    expect(isIgnored(state, '/repo/deep/top', false)).toBe(false);
    expect(isIgnored(state, '/elsewhere/a.tmp', false)).toBe(false);
  });

  it('applies a directory-only rule to directories alone', () => {
    const state = addIgnoreDirectory(EMPTY_IGNORE, '/repo', { ignore: 'cache/' }, false);
    expect(isIgnored(state, '/repo/cache', true)).toBe(true);
    expect(isIgnored(state, '/repo/cache', false)).toBe(false);
  });

  it('lets the last matching rule win, so a negation re-includes', () => {
    const state = addIgnoreDirectory(EMPTY_IGNORE, '/repo', { ignore: '*.log\n!keep.log\n' }, false);
    expect(isIgnored(state, '/repo/a.log', false)).toBe(true);
    expect(isIgnored(state, '/repo/keep.log', false)).toBe(false);
  });

  it('lets a deeper directory and a later file override an earlier one', () => {
    const outer = addIgnoreDirectory(EMPTY_IGNORE, '/repo', { ignore: '*.txt\n', rgignore: '!rg.txt\n' }, false);
    const inner = addIgnoreDirectory(outer, '/repo/sub', { ignore: '!inner.txt\n' }, false);
    expect(isIgnored(inner, '/repo/sub/inner.txt', false)).toBe(false);
    expect(isIgnored(inner, '/repo/sub/other.txt', false)).toBe(true);
    expect(isIgnored(inner, '/repo/rg.txt', false)).toBe(false);
  });

  it('reads .gitignore only inside a git repository, from this directory or any parent', () => {
    const outside = addIgnoreDirectory(EMPTY_IGNORE, '/repo', { gitignore: '*.log\n' }, false);
    expect(isIgnored(outside, '/repo/a.log', false)).toBe(false);
    const inside = addIgnoreDirectory(EMPTY_IGNORE, '/repo', { gitignore: '*.log\n' }, true);
    expect(isIgnored(inside, '/repo/a.log', false)).toBe(true);
    // A directory below a repository root is still inside the repository.
    const below = addIgnoreDirectory(inside, '/repo/sub', {}, false);
    expect(isIgnored(below, '/repo/sub/a.log', false)).toBe(true);
    // A repository found only below an ancestor with a .gitignore also enables that ancestor's rules.
    const nested = addIgnoreDirectory(outside, '/repo/vendor', {}, true);
    expect(isIgnored(nested, '/repo/vendor/a.log', false)).toBe(true);
  });

  it('keeps .ignore above .gitignore within one directory', () => {
    const state = addIgnoreDirectory(EMPTY_IGNORE, '/repo', { gitignore: '*.log\n', ignore: '!a.log\n' }, true);
    expect(isIgnored(state, '/repo/a.log', false)).toBe(false);
    expect(isIgnored(state, '/repo/b.log', false)).toBe(true);
  });
});
