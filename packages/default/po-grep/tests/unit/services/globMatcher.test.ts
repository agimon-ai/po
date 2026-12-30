import { describe, expect, it } from 'vitest';

import { compileGlobRule } from '../../../src/services/globMatcher';

function rule(line: string) {
  const compiled = compileGlobRule(line);
  if (!compiled) throw new Error(`no rule for ${JSON.stringify(line)}`);
  return compiled;
}

describe('compileGlobRule', () => {
  it.each(['', '   ', '# comment'])('compiles %j to nothing', (line) => {
    expect(compileGlobRule(line)).toBeUndefined();
  });

  it('reads negation and the directory-only suffix, and a backslash keeps a literal # or !', () => {
    expect(rule('!keep.log')).toMatchObject({ negated: true, directoryOnly: false });
    expect(rule('cache/')).toMatchObject({ negated: false, directoryOnly: true });
    expect(rule('\\#file').matches('#file')).toBe(true);
    expect(rule('\\!file')).toMatchObject({ negated: false });
    expect(rule('\\!file').matches('!file')).toBe(true);
  });

  it('trims trailing spaces unless they are escaped', () => {
    expect(rule('name   ').matches('name')).toBe(true);
    expect(rule('name\\ ').matches('name ')).toBe(true);
    expect(rule('name\\ ').matches('name')).toBe(false);
  });

  it.each<[string, string, boolean]>([
    ['*.log', 'a.log', true],
    ['*.log', 'dir/a.log', true],
    ['*.log', 'a.logx', false],
    ['/build', 'build', true],
    ['/build', 'src/build', false],
    ['docs/*.tmp', 'docs/a.tmp', true],
    ['docs/*.tmp', 'docs/sub/a.tmp', false],
    ['docs/*.tmp', 'x/docs/a.tmp', false],
    ['**/gen', 'gen', true],
    ['**/gen', 'a/b/gen', true],
    ['a/**', 'a/b/c', true],
    ['a/**', 'a', false],
    ['a/**/z', 'a/z', true],
    ['a/**/z', 'a/b/c/z', true],
    ['a/**/z', 'a/b/c/y', false],
    ['?.txt', 'a.txt', true],
    ['?.txt', 'ab.txt', false],
    ['[ab]*.ts', 'axe.ts', true],
    ['[ab]*.ts', 'cxe.ts', false],
    ['[!ab]*.ts', 'cxe.ts', true],
    ['[^ab]*.ts', 'axe.ts', false],
    ['*.{md,ts}', 'x.ts', true],
    ['*.{md,ts}', 'x.js', false],
    ['a.b+c(d)', 'a.b+c(d)', true],
    ['a.b+c(d)', 'aXb+c(d)', false],
    ['*', 'dir/file', true],
    ['dir/*', 'dir/a/b', false],
    ['\\*star', '*star', true],
    ['\\*star', 'xstar', false],
  ])('%s against %s is %s', (line, path, expected) => {
    expect(rule(line).matches(path)).toBe(expected);
  });

  it('treats an unclosed bracket or brace as literal text instead of failing', () => {
    expect(rule('a[b').matches('a[b')).toBe(true);
    expect(rule('a{b').matches('a{b')).toBe(true);
  });
});
