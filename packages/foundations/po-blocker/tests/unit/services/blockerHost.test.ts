import { describe, expect, it, vi } from 'vitest';

import { legacyBinding } from '../../../src/services/blockerHost';

describe('optional feedback projection', () => {
  it('ignores late notifications and withdrawal from a replaced generation', () => {
    const binding = legacyBinding();
    const changed = vi.fn();
    const unsubscribe = binding.onLegacyChanged(changed);
    const listeners = new Set<() => void>();
    const source = {
      open: vi.fn(),
      closeObjective: vi.fn(),
      onChanged(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const first = binding.bind(source);
    const second = binding.bind(source);
    for (const listener of listeners) listener();
    first();
    expect(binding.legacy()).toBe(source);
    expect(changed).toHaveBeenCalledTimes(3);
    second();
    expect(binding.legacy()).toBeUndefined();
    expect(listeners.size).toBe(0);
    expect(changed).toHaveBeenCalledTimes(4);
    unsubscribe();
    binding.bind(source)();
    expect(changed).toHaveBeenCalledTimes(4);
  });
});
