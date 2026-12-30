import { expect, it, vi } from 'vitest';

import { createOpeningAdmissions } from '../../src/builders/server/openingAdmission';

it('joins one opening generation without confusing disconnect, readiness and supersession', async () => {
  const registry = createOpeningAdmissions();
  const started = Promise.withResolvers<void>();
  const leave = new AbortController();
  const sibling = new AbortController();
  const first = registry.join('s', started.promise, leave.signal);
  const second = registry.join('s', started.promise, sibling.signal);
  leave.abort(new Error('closed'));
  await expect(first).rejects.toThrow('closed');
  let generation = 1;
  const capability = { submit: vi.fn(), lookup: vi.fn() };
  const retire = registry.publish('s', { generation, capability, current: () => generation === 1 });
  expect((await second)?.capability).toBe(capability);
  expect(() => registry.publish('s', { generation, capability, current: () => true })).toThrow();
  generation++;
  expect(registry.read('s')).toBeUndefined();
  const close = registry.publish('s', { generation, capability, current: () => true });
  retire();
  expect(registry.read('s')?.generation).toBe(2);
  close();
  started.resolve();
  expect(await registry.join('s', started.promise, sibling.signal)).toBeUndefined();
});
