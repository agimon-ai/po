import { describe, expect, it } from 'vitest';

import {
  authorLineRange,
  splitAuthorLine,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorLineRange';

describe('Author line reveal', () => {
  it('splits a :line or :line:column link off the path', () => {
    expect(splitAuthorLine('src/a.ts:12')).toEqual({ path: 'src/a.ts', reveal: { line: 12 } });
    expect(splitAuthorLine('src/a.ts:12:4')).toEqual({ path: 'src/a.ts', reveal: { line: 12, column: 4 } });
    expect(splitAuthorLine('src/a.ts:0')).toEqual({ path: 'src/a.ts' });
    expect(splitAuthorLine('src/a.ts')).toEqual({ path: 'src/a.ts' });
  });

  it('finds the line range the native source view selects', () => {
    expect(authorLineRange('one\ntwo\nthree', 2)).toEqual({ from: 4, to: 7 });
    expect(authorLineRange('one\ntwo', 2, 2)).toEqual({ from: 5, to: 7 });
    expect(authorLineRange('one', 3)).toBeUndefined();
  });
});
