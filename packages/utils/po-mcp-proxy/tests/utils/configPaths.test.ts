import { describe, expect, it } from 'vitest';

import { collectConfigPath, toConfigPaths, toConfigSources } from '../../src/utils/configPaths';

/**
 * Normalisation between the CLI's repeatable `--config` flag and the ordered layer
 * list every consumer downstream expects.
 */
describe('collectConfigPath', () => {
  it('accumulates repeated occurrences in order', () => {
    // Commander hands the previous value back on each occurrence.
    const first = collectConfigPath('global.yaml', undefined);
    const second = collectConfigPath('project.yaml', first);

    expect(second).toEqual(['global.yaml', 'project.yaml']);
  });

  it('yields a one-entry list for a single occurrence', () => {
    expect(collectConfigPath('only.yaml', undefined)).toEqual(['only.yaml']);
  });

  it('does not mutate the list it was given', () => {
    const previous = ['global.yaml'];

    collectConfigPath('project.yaml', previous);

    expect(previous).toEqual(['global.yaml']);
  });
});

describe('toConfigPaths', () => {
  it('wraps a single path', () => {
    expect(toConfigPaths('one.yaml')).toEqual(['one.yaml']);
  });

  it('passes an ordered list through unchanged', () => {
    expect(toConfigPaths(['a.yaml', 'b.yaml'])).toEqual(['a.yaml', 'b.yaml']);
  });

  it('returns an empty list when nothing was supplied', () => {
    expect(toConfigPaths(undefined)).toEqual([]);
    expect(toConfigPaths([])).toEqual([]);
  });
});

describe('toConfigSources', () => {
  it('preserves order and marks every layer required', () => {
    // A typo on the command line must fail loudly rather than silently resolve to a
    // smaller server set.
    expect(toConfigSources(['global.yaml', 'project.yaml'])).toEqual([
      { path: 'global.yaml' },
      { path: 'project.yaml' },
    ]);
  });

  it('maps an empty list to no sources', () => {
    expect(toConfigSources([])).toEqual([]);
  });
});
