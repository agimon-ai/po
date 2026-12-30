import { expect, it, vi } from 'vitest';

import { openParticipation, type ParticipationSnapshot } from '../../src/server/assistantParticipation';

const access = { actorId: 'alice', sessionId: 's', accessEpoch: 1 };
const allow = async () => true;
const queue = ['a', 'b'].map((id) => ({
  id,
  text: '',
  delivery: 'nextRun' as const,
  scheduling: 'automatic' as const,
  disposition: 'pending' as const,
}));
const idle = async () => ({ operation: null, queue });
function fixture() {
  let persisted: ParticipationSnapshot = { state: 'on', revision: 0, heldIds: [] };
  const read = vi.fn(async () => persisted);
  const save = vi.fn(
    async (
      _actor: typeof access,
      revision: number,
      state: ParticipationSnapshot['state'],
      heldIds: readonly string[],
    ) => {
      if (revision !== persisted.revision) throw new Error('stale');
      persisted = { state, heldIds, revision: revision + 1 };
      return persisted;
    },
  );
  return {
    read,
    save,
    finishDrain: async (revision: number) => save(access, revision, 'off', persisted.heldIds),
    hold: async (ids: readonly string[]) =>
      save(access, persisted.revision, persisted.state, [...new Set([...persisted.heldIds, ...ids])]),
  };
}
it('completes the drain on idle after restart and retains held inputs', async () => {
  const store = fixture();
  const busy = async () => ({ queue, operation: { id: 'op', kind: 'run' as const, status: 'open' as const } });
  await (await openParticipation(store)).set(access, 0, 'off', busy, allow);
  const after = await openParticipation(store);
  await after.settle(busy);
  expect(after.state()).toBe('pending-off');
  await after.settle(idle);
  expect(await store.read()).toEqual({ state: 'off', revision: 2, heldIds: ['a', 'b'] });
});
it('holds across restart and only releases the original author’s selected item after reactivation', async () => {
  const store = fixture();
  const before = await openParticipation(store);
  await before.set(access, 0, 'off', idle, allow);
  const after = await openParticipation(store);
  expect(after.isEnabled()).toBe(false);
  await after.set(access, 1, 'on', idle, allow);
  expect(after.canDispatch('a')).toBe(false);
  await expect(after.reauthorize(access, 'a', 2, async () => false)).rejects.toThrow();
  await after.reauthorize(access, 'a', 2, allow);
  expect(after.canDispatch('a')).toBe(true);
  expect(after.canDispatch('b')).toBe(false);
  await expect(after.reauthorize(access, 'b', 2, allow)).rejects.toThrow();
});
it('fences admission before the busy snapshot resolves and rejects racing stale toggles', async () => {
  const store = fixture();
  const controller = await openParticipation(store);
  const off = controller.set(
    access,
    0,
    'off',
    async () => {
      expect(controller.isEnabled()).toBe(false);
      return { queue, operation: { id: 'op', kind: 'run', status: 'open' } };
    },
    allow,
  );
  const stale = controller.set(access, 0, 'on', idle, allow);
  await expect(off).resolves.toMatchObject({ state: 'pending-off' });
  await expect(stale).rejects.toThrow(/revision/u);
  expect((await openParticipation(store)).canDispatch('new')).toBe(false);
});
it('does not lose an idle notification racing the pending-off commit', async () => {
  const store = fixture();
  const controller = await openParticipation(store);
  let settled: Promise<void> | undefined;
  await controller.set(
    access,
    0,
    'off',
    async () => {
      settled = controller.settle(idle);
      return { queue, operation: { id: 'op', kind: 'run', status: 'open' } };
    },
    allow,
  );
  await settled;
  expect(controller.state()).toBe('off');
  expect((await store.read()).revision).toBe(2);
});
it('does not trust an old on state if both commit and recovery read fail', async () => {
  const store = fixture();
  const controller = await openParticipation(store);
  store.save.mockRejectedValueOnce(new Error('lost write'));
  store.read.mockRejectedValueOnce(new Error('lost read'));
  await expect(controller.set(access, 0, 'off', idle, allow)).rejects.toThrow(/unavailable/u);
  expect(controller.isEnabled()).toBe(false);
});
