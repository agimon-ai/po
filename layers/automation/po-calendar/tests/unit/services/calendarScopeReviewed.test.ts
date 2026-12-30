import { afterEach, expect, it, vi } from 'vitest';

import { calendarVisible } from '../../../src/services/calendarScope';
import { draft, scopeFixture } from './calendarScopeTestSupport';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture(central?: Parameters<typeof scopeFixture>[0]) {
  const f = await scopeFixture(central);
  cleanup.push(() => f.store.close());
  f.setNow(Date.now());
  return f;
}

it('refuses a reviewed pause, resume or cancel atomically when the revision moved, and applies it when it did not', async () => {
  const f = await fixture();
  const event = await f.session.create(draft);
  await f.session.update(event.id, { title: 'Edited' });
  await expect(f.workspace.action(event.id, 'cancel', event.revision)).rejects.toMatchObject({ status: 403 });
  await expect(f.session.action(event.id, 'cancel', event.revision)).rejects.toMatchObject({ status: 409 });
  expect((await f.store.get(event.id))?.status).toBe('active');
  const current = (await f.store.get(event.id))!;
  const paused = await f.session.action(event.id, 'pause', current.revision);
  expect(paused).toMatchObject({ status: 'paused', revision: current.revision + 1 });
  expect(f.abort).not.toHaveBeenCalled();
});

it('refuses a reviewed write if an unclaimed event changes owner during the write', async () => {
  const f = await fixture();
  const event = await f.global.create(draft);
  const principal = { issuer: 'i', subject: 'owner' };
  const update = f.store.update.bind(f.store);
  vi.spyOn(f.store, 'update').mockImplementationOnce(async (...args) => {
    await f.store.claimGlobals(principal, true);
    return update(...args);
  });
  await expect(f.global.action(event.id, 'cancel', event.revision)).rejects.toThrow('belongs to someone else');
  expect(await f.store.get(event.id)).toMatchObject({
    status: 'active',
    revision: event.revision,
    owner: { level: 'global', principal },
  });
  expect(f.abort).not.toHaveBeenCalled();
});
it('refuses run-now with an expected revision instead of running it unguarded', async () => {
  const f = await fixture();
  const event = await f.session.create(draft);
  await expect(f.session.action(event.id, 'run-now', event.revision)).rejects.toMatchObject({ status: 409 });
  expect(f.scheduler.runNow).not.toHaveBeenCalled();
});

it('refuses a reviewed action or update on an event only the central path holds', async () => {
  const call = vi.fn(async () => ({}));
  const f = await fixture({ enabled: () => true, prepare: vi.fn(), call });
  await expect(f.session.action('missing', 'cancel', 1)).rejects.toMatchObject({ status: 409 });
  await expect(f.session.update('missing', { title: 'x' }, 1)).rejects.toMatchObject({ status: 409 });
  expect(call).not.toHaveBeenCalled();
});

it('uses one visibility rule for the catalogue and coordinator reach', async () => {
  const f = await fixture();
  const event = await f.scope({ level: 'session', workspaceId: 'workspace', sessionId: 'sibling' }).create({
    ...draft,
    target: { kind: 'existingSession', sessionId: 'sibling' },
  });
  const workspace = { level: 'workspace', workspaceId: 'workspace' } as const;
  const other = { level: 'workspace', workspaceId: 'other' } as const;
  expect(calendarVisible(workspace, event)).toBe(true);
  expect(calendarVisible(other, event)).toBe(false);
  expect((await f.workspace.page({})).events.map(({ id }) => id)).toEqual([event.id]);
  expect(await f.scope(other).page({})).toMatchObject({ events: [] });
});

it('keeps another principal’s private central job out of an unclaimed global scope, and shared ones in', () => {
  const job = (visibility: 'private' | 'shared') =>
    ({
      owner: { level: 'global', principal: { issuer: 'i', subject: 'other' } },
      centralJob: { visibility, origin: { principal: { issuer: 'i', subject: 'other' } } },
    }) as never;
  const unclaimed = { level: 'global' } as const;
  const claimed = { level: 'global', principal: { issuer: 'i', subject: 'me' } } as const;
  expect(calendarVisible(unclaimed, job('private'))).toBe(false);
  expect(calendarVisible(claimed, job('private'))).toBe(false);
  expect(calendarVisible(unclaimed, job('shared'))).toBe(true);
  expect(calendarVisible(unclaimed, { owner: { level: 'global' } } as never)).toBe(true);
});
