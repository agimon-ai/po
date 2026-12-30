import { describe, expect, it } from 'vitest';

import { escapeForDoubleQuotes, escapeShellArg, substituteShellPlaceholder } from '../../../src/services/workflowShell';

describe('escapeShellArg', () => {
  it('wraps a clean value in single quotes', () => {
    expect(escapeShellArg('hello')).toBe("'hello'");
  });

  it('neutralises embedded single quotes', () => {
    expect(escapeShellArg("o'brien")).toBe("'o'\\''brien'");
  });

  it('wraps an empty value', () => {
    expect(escapeShellArg('')).toBe("''");
  });
});

describe('escapeForDoubleQuotes', () => {
  it('leaves a value with no double-quote specials untouched', () => {
    expect(escapeForDoubleQuotes("hello world it's fine")).toBe("hello world it's fine");
  });

  it('escapes a dollar sign', () => {
    expect(escapeForDoubleQuotes('a$b')).toBe('a\\$b');
  });

  it('escapes a double quote', () => {
    expect(escapeForDoubleQuotes('a"b')).toBe('a\\"b');
  });

  it('escapes a backtick', () => {
    expect(escapeForDoubleQuotes('a`b')).toBe('a\\`b');
  });

  it('escapes a backslash', () => {
    expect(escapeForDoubleQuotes('a\\b')).toBe('a\\\\b');
  });
});

describe('substituteShellPlaceholder', () => {
  it('escapes the value for a double-quoted slot', () => {
    expect(substituteShellPlaceholder('x "{v}" y', '{v}', 'a$b`c"d')).toBe('x "a\\$b\\`c\\"d" y');
  });

  it('escapes the value for a single-quoted slot', () => {
    expect(substituteShellPlaceholder("x '{v}' y", '{v}', "o'brien")).toBe("x 'o'\\''brien' y");
  });

  it('wraps a bare placeholder value as a single safe token', () => {
    expect(substituteShellPlaceholder('x {v} y', '{v}', 'a b')).toBe("x 'a b' y");
  });

  it('does not treat $ sequences in the value as String.replace patterns', () => {
    expect(substituteShellPlaceholder('echo "{v}"', '{v}', '$1$&$$')).toBe('echo "\\$1\\$&\\$\\$"');
  });

  it('replaces every occurrence using each placeholder’s own quote context', () => {
    expect(substituteShellPlaceholder('"{v}" {v}', '{v}', 'a"b')).toBe('"a\\"b" \'a"b\'');
  });

  it('returns the template unchanged when the placeholder is absent', () => {
    expect(substituteShellPlaceholder('no placeholder here', '{v}', 'x')).toBe('no placeholder here');
  });
});
