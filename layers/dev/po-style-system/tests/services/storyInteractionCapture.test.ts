import { expect, it, vi } from 'vitest';

import { createStoryInteractionCapture } from '../../src/services/storyInteractionCapture';

it('orders versioned providers by priority and stable id and withdraws only the owning generation', () => {
  const registry = createStoryInteractionCapture();
  const base = { version: 1 as const, id: 'z', priority: 2, capture: vi.fn() };
  expect(() => registry.register({ ...base, version: 2 as 1 })).toThrow();
  const remove = registry.register(base);
  const alpha = vi.fn(),
    next = vi.fn(),
    top = vi.fn();
  const old = registry.register({ ...base, id: 'a', capture: alpha });
  expect(registry.current()).toBe(alpha);
  const withdraw = registry.register({ ...base, id: 'a', capture: next });
  old();
  old();
  const highest = registry.register({ ...base, priority: 3, capture: top });
  expect(registry.current()).toBe(top);
  highest();
  expect(registry.current()).toBe(next);
  withdraw();
  expect(registry.current()).toBe(base.capture);
  remove();
  expect(registry.current()).toBeUndefined();
});
