import { describe, it, expect } from 'vitest';

import {
  requests,
  evidence,
  checks,
  decisionAllowed,
  findRequest,
  pointer,
  saveLayout,
  type Defaults,
} from '../../src/extensions/(frontend)/template/_views/JourneyGlobalState.fixture';

describe('Home attention', () => {
  const build = findRequest(requests, evidence.pointer)!;
  it('keeps repeated IDs across hosts and kinds separate, and never substitutes a missing pointer', () => {
    expect(build).toMatchObject({ session: 'tuck', id: 'B', revision: 3, host: 'Office Mac', name: 'Build' });
    expect(requests.find((row) => row.id === 'A')?.session).toBe('mira');
    expect(findRequest(requests, 'B')).toBeUndefined();
    const remaining = requests.filter((item) => pointer(item) !== pointer(build));
    expect(remaining.filter((row) => row.host === 'Office Mac' && row.kind === 'approval')).toHaveLength(1);
    expect(remaining.filter((row) => row.host === 'Travel Mac' && row.id === 'B')).toHaveLength(1);
    expect(remaining.filter((row) => row.kind === 'question' && row.id === 'B')).toHaveLength(1);
    expect(decisionAllowed(remaining, build, 'Current', true)).toBe(false);
  });
  it('revalidates the pinned revision even after inspection', () => {
    expect(decisionAllowed(requests, build, 'Current', false)).toBe(false);
    expect(decisionAllowed(requests, build, 'Current', true)).toBe(true);
    const changed = { ...build, revision: 4 };
    expect(decisionAllowed([changed], build, 'Current', true)).toBe(false);
    expect(decisionAllowed([changed], changed, 'Current', true)).toBe(false);
  });
  it.each(checks.slice(1))('blocks decisions for %s', (state) =>
    expect(decisionAllowed(requests, build, state, true)).toBe(false),
  );
});
describe('Layout defaults', () => {
  const initial: Defaults = { 'Office Mac': 'Outback', Outback: 'Inherit' };
  it('rechecks only affected launches and preserves the rollback snapshot', () => {
    expect(saveLayout(initial, 'Office Mac', 'Elegant').notice).toContain('Launch checked: Elegant');
    const workspace = saveLayout(initial, 'Outback', 'Outback');
    expect(saveLayout(workspace.defaults, 'Office Mac', 'Elegant').notice).toContain('Running layout unchanged');
    expect(initial.Outback).toBe('Inherit');
  });
});
it('rechecks the exact evidence and action even with matching owner and revision', () => {
  const build = findRequest(requests, evidence.pointer)!;
  for (const update of [{ preview: 'replacement' }, { preview: '' }, { summary: 'Replace a different file?' }]) {
    expect(decisionAllowed([{ ...build, ...update }], build, 'Current', true)).toBe(false);
  }
});
