import { describe, expect, it } from 'vitest';

import { selectionProvenance } from '../../src/web/features/selection/selectionProvenance';

describe('selectionProvenance', () => {
  it('names the workspace when its own value matches', () => {
    expect(selectionProvenance('copilot', [{ value: 'copilot', origin: 'repository' }])).toBe('workspace');
  });
  it('names the computer when the host value matches', () => {
    expect(selectionProvenance('copilot', [{ value: 'copilot', origin: 'host' }])).toBe('computer');
  });
  it('names Global when only the cached Global value matches', () => {
    expect(selectionProvenance('en', [{ value: 'en', origin: 'default', fromGlobal: true }])).toBe('global');
  });
  it('prefers the workspace over the computer and Global', () => {
    expect(
      selectionProvenance('a', [
        { value: 'a', origin: 'default', fromGlobal: true },
        { value: 'a', origin: 'host' },
        { value: 'a', origin: 'repository' },
      ]),
    ).toBe('workspace');
  });
  it('compares domains as a set', () => {
    expect(selectionProvenance(['b', 'a'], [{ value: ['a', 'b'], origin: 'repository' }])).toBe('workspace');
  });
  it('falls back to this session on a mismatch, a built-in default, or no value', () => {
    expect(selectionProvenance('x', [{ value: 'y', origin: 'repository' }])).toBe('session');
    expect(selectionProvenance('x', [{ value: 'x', origin: 'default' }])).toBe('session');
    expect(selectionProvenance('', [{ value: '', origin: 'repository' }])).toBe('session');
  });
});
