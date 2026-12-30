import { Value } from 'typebox/value';
import { expect, it, vi } from 'vitest';

import { ReviewSettingsPreviewSchema, ReviewSettingsWriteSchema } from '../../../src/schemas/reviewSettings';
import { createReviewSettingsRegistry } from '../../../src/services/reviewSettingsRegistry';

it('invalidates each active session before host reload and releases subscriptions', () => {
  using warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const registry = createReviewSettingsRegistry();
  let cancellations = 0;
  registry.onHostWrite!(() => {
    throw new Error('retiring session');
  });
  const stop = registry.onHostWrite!(() => cancellations++);
  registry.notifyHostWrite!();
  expect(warn).toHaveBeenCalledWith('Review settings host invalidation listener failed', new Error('retiring session'));
  expect(cancellations).toBe(1);
  stop();
  registry.notifyHostWrite!();
  expect(cancellations).toBe(1);
  registry.onHostWrite!(() => cancellations++);
  registry.dispose();
  registry.notifyHostWrite!();
  expect(cancellations).toBe(1);
});

const goal = {
  id: 'goal',
  order: 10,
  icon: 'target',
  label: 'Goal',
  description: 'Goal review',
  defaultEnabled: true,
  selection: 'single',
  maxModels: 1,
  supportsWorkspace: true,
} as const;

it('orders descriptors and isolates host mounts', () => {
  const state = createReviewSettingsRegistry();
  const code = { ...goal, id: 'code', order: 20 };
  state.register(code);
  state.register(goal);
  expect(state.snapshot()).toEqual([goal, code]);
  expect(createReviewSettingsRegistry().snapshot()).toEqual([]);
  // An atomic reload registers the replacement while the retiring generation still holds the id.
  const replacement = state.register({ ...goal, label: 'Goal v2' });
  expect(state.lookup('goal')?.label).toBe('Goal v2');
  replacement();
  expect(state.lookup('goal')).toEqual(goal);
  expect(state.registryRevision).toBe(4);
  state.dispose();
  expect(state.snapshot()).toEqual([]);
  expect(() => state.register(goal)).toThrow(/disposed/);
});

it('does not let stale cleanup remove a replacement registration', () => {
  const state = createReviewSettingsRegistry();
  const remove = state.register(goal);
  remove();
  expect(state.lookup(goal.id)).toBeUndefined();
  state.register(goal);
  remove();
  expect(state.lookup(goal.id)).toEqual(goal);
  expect(state.registryRevision).toBe(3);
});

it.each([
  { id: 'constructor' },
  { id: 'prototype' },
  { id: 'bad.id' },
  { id: '__proto__' },
  { id: 'A' },
  { label: ' ' },
  { maxModels: 2 },
  { render: () => null },
])('rejects invalid metadata %o', (invalid) => {
  const registry = createReviewSettingsRegistry();
  expect(() => registry.register({ ...goal, ...invalid })).toThrow(/Invalid/);
  expect(registry.registryRevision).toBe(0);
});
it('detaches contributions and breaks order ties by id', () => {
  const registry = createReviewSettingsRegistry();
  const entry = { ...goal, id: 'third' };
  registry.register(entry);
  entry.id = 'changed';
  registry.register(goal);
  expect(registry.snapshot().map((item) => item.id)).toEqual(['goal', 'third']);
  expect(Object.isFrozen(registry.lookup('third'))).toBe(true);
});
it('supports ordered Story triggers and checks the default', async () => {
  const registry = createReviewSettingsRegistry();
  const story = {
    ...goal,
    id: 'story',
    icon: 'image',
    requiresInput: 'image',
    fallback: true,
    maxFallbackModels: 2,
    triggers: ['artifact', 'on-demand'],
    defaultTrigger: 'artifact',
  } as const;
  registry.register({ ...story, interactionCoverage: async () => 'supported' });
  expect(await registry.interactionCoverage?.(registry.lookup('story')!)).toBe('supported');
  expect(registry.lookup('story')).toEqual(story);
  expect(() => registry.register({ ...story, triggers: ['on-demand'] })).toThrow(/Invalid/);
  expect(() => registry.register({ ...story, maxFallbackModels: 3 })).toThrow(/Invalid/);
});
it('bounds preview chains and supports clearing the staged fields', () => {
  const normalizedDraft = { enabled: true, models: [], fallbackModels: ['p/b'], trigger: 'artifact' };
  const preview = { normalizedDraft, resolvedDestinations: ['p/a', 'p/b'], draftPolicyRevision: 'a'.repeat(64) };
  expect(Value.Check(ReviewSettingsPreviewSchema, preview)).toBe(true);
  expect(Value.Check(ReviewSettingsPreviewSchema, { ...preview, resolvedDestinations: ['p/a', 'p/a'] })).toBe(false);
  const write = {
    expectedHash: '',
    expectedDraftPolicyRevision: preview.draftPolicyRevision,
    changes: [{ id: 'story', trigger: null, fallbackModels: null, models: null, enabled: null }],
  };
  expect(Value.Check(ReviewSettingsWriteSchema, write)).toBe(true);
  expect(Value.Check(ReviewSettingsWriteSchema, { ...write, expectedDraftPolicyRevision: 'invalid' })).toBe(false);
});
