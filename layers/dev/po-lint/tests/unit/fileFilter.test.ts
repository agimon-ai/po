import { describe, it, expect } from 'vitest';

import { filterByConfigIgnore, filterTrackableFiles, isIgnoredByConfig } from '../../src/services/fileFilter';
import type { ResolvedConfig } from '../../src/types/vibeLint';
import { testPath } from '../testPath';

function makeConfig(ignore: string[], configRoot = '/repo'): ResolvedConfig {
  return {
    configRoot,
    rules: new Map(),
    overrides: [],
    boundaries: [],
    ignore,
    plugins: [],
  };
}

describe('fileFilter', () => {
  it('resolves explicit workspace-relative paths and rejects escape', () => {
    expect(filterTrackableFiles(testPath, ['src/a.ts', '/repo/src/a.ts', '../other.ts'], '/repo')).toEqual([
      '/repo/src/a.ts',
    ]);
  });
  describe('isIgnoredByConfig', () => {
    it('should ignore files matching a pattern', () => {
      const config = makeConfig(['**/*.md']);
      expect(isIgnoredByConfig(testPath, '/repo/docs/readme.md', config)).toBe(true);
      expect(isIgnoredByConfig(testPath, '/repo/src/a.ts', config)).toBe(false);
    });

    it('should match dot directories', () => {
      const config = makeConfig(['**/.wrangler/**']);
      expect(isIgnoredByConfig(testPath, '/repo/app/.wrangler/state.ts', config)).toBe(true);
    });

    it('should re-include via negation patterns with last match winning', () => {
      const config = makeConfig(['**/*.md', '!docs/keep.md']);
      expect(isIgnoredByConfig(testPath, '/repo/docs/keep.md', config)).toBe(false);
      expect(isIgnoredByConfig(testPath, '/repo/docs/other.md', config)).toBe(true);
    });

    it('should let a later ignore pattern override an earlier negation', () => {
      const config = makeConfig(['!**/*.md', '**/*.md']);
      expect(isIgnoredByConfig(testPath, '/repo/docs/readme.md', config)).toBe(true);
    });

    it('should short-circuit when ignore list is empty', () => {
      const config = makeConfig([]);
      expect(isIgnoredByConfig(testPath, '/repo/docs/readme.md', config)).toBe(false);
    });
  });

  describe('filterByConfigIgnore', () => {
    it('should drop only config-ignored files', () => {
      const config = makeConfig(['**/*.gen.ts']);
      const result = filterByConfigIgnore(testPath, ['/repo/src/routeTree.gen.ts', '/repo/src/app.ts'], config);
      expect(result).toEqual(['/repo/src/app.ts']);
    });
  });
});
