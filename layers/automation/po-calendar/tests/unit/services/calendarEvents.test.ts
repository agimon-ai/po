import { afterEach, expect, it, vi } from 'vitest';

import type { CalendarCaller } from '../../../src/schemas/calendarEvents';
import { createCalendarEventsService, createCalendarSourcesService } from '../../../src/services/calendarEvents';
import { scopeFixture } from './calendarScopeTestSupport';

/** A calling plugin's scope: `owner` names its package and `dispose` runs what it owns, like a generation ending. */
interface TestCaller extends CalendarCaller {
  dispose(): void;
}
const callers: TestCaller[] = [];
afterEach(() => {
  for (const caller of callers.splice(0)) caller.dispose();
});
function plugin(packageName?: string): TestCaller {
  const cleanups: (() => void)[] = [];
  const caller: TestCaller = {
    owner: packageName
      ? { kind: 'package', packageName, origin: 'unknown' }
      : { kind: 'host', packageName: null, origin: 'unknown' },
    own: (cleanup) => {
      cleanups.push(cleanup);
    },
    dispose: () => {
      for (const cleanup of cleanups.splice(0).reverse()) cleanup();
    },
  };
  callers.push(caller);
  return caller;
}
const event = {
  title: 'Standup',
  prompt: 'Run standup',
  schedule: { kind: 'interval' as const, seconds: 60 },
  target: { kind: 'existingSession' as const },
};

async function fixture() {
  const f = await scopeFixture();
  const validateAction = vi.fn(async () => undefined);
  const events = createCalendarEventsService({
    root: f.root,
    owner: { workspaceId: 'workspace', sessionId: 'session' },
    validateAction,
  });
  return { ...f, events, validateAction };
}

it('keys writes by the calling plugin and fills ownership and target ids from its own session', async () => {
  const f = await fixture();
  const writer = f.events.writer(plugin('@agimon-ai/po-agiflow'), 'session');
  await expect(writer.create('standup', { ...event, owner: { level: 'global' } } as never)).rejects.toMatchObject({
    status: 400,
  });
  const created = await writer.create('standup', event);
  expect(created).toMatchObject({
    owner: { level: 'session', workspaceId: 'workspace', sessionId: 'session' },
    target: { kind: 'existingSession', sessionId: 'session' },
    source: { packageName: '@agimon-ai/po-agiflow', externalId: 'standup' },
  });
  await expect(writer.create('standup', event)).rejects.toMatchObject({ status: 409 });
  expect((await writer.upsert('standup', { ...event, title: 'Renamed' })).title).toBe('Renamed');
  expect((await writer.list()).map((item) => item.source?.externalId)).toEqual(['standup']);
  expect(await f.events.writer(plugin('@agimon-ai/other'), 'session').list()).toEqual([]);

  const workspace = f.events.writer(plugin('@agimon-ai/po-agiflow'), 'workspace');
  const fresh = await workspace.create('nightly', { ...event, target: { kind: 'newSession', cwd: '/repo' } });
  expect(fresh).toMatchObject({
    owner: { level: 'workspace', workspaceId: 'workspace' },
    target: { kind: 'newSession', workspaceId: 'workspace', cwd: '/repo' },
  });
  expect((await workspace.cancel('nightly')).status).toBe('cancelled');
  await expect(workspace.cancel('nightly-missing')).rejects.toMatchObject({ status: 404 });
});

it('refuses callers without a plugin identity, bad input and writes after the session closes', async () => {
  const f = await fixture();
  expect(() => f.events.writer(plugin(), 'session')).toThrow('poServer');
  expect(() => f.events.writer(plugin('p'), 'global' as never)).toThrow('level');
  const writer = f.events.writer(plugin('p'), 'session');
  await expect(writer.create('', event)).rejects.toMatchObject({ status: 400 });
  await expect(
    writer.create('x', { ...event, target: { kind: 'existingSession', sessionId: 'foreign' } } as never),
  ).rejects.toMatchObject({ status: 400 });
  await expect(writer.create('x', [] as never)).rejects.toMatchObject({ status: 400 });
  f.events.dispose();
  await expect(writer.list()).rejects.toMatchObject({ status: 409 });
});

it('returns detached copies', async () => {
  const f = await fixture();
  const writer = f.events.writer(plugin('p'), 'session');
  const created = await writer.create('x', event);
  created.title = 'Changed';
  expect((await writer.list())[0]?.title).toBe('Standup');
});

it('closes a writer when the contributing plugin generation ends', async () => {
  const f = await fixture();
  const context = plugin('p');
  const writer = f.events.writer(context, 'session');
  await writer.create('x', event);
  context.dispose();
  await expect(writer.upsert('x', event)).rejects.toMatchObject({ status: 409 });
  await expect(writer.cancel('x')).rejects.toMatchObject({ status: 409 });
});

it('pauses, resumes, runs and reads history only for the calling plugin', async () => {
  const f = await fixture();
  const writer = f.events.writer(plugin('p'), 'session');
  const created = await writer.create('x', event);
  expect(await writer.action('x', 'pause')).toMatchObject({ status: 'paused', pauseReason: 'manual' });
  expect((await writer.action('x', 'resume')).status).toBe('active');
  await writer.action('x', 'run-now');
  expect(f.scheduler.runNow).toHaveBeenCalledWith(created.id);
  expect(await writer.history('x')).toEqual({ occurrences: [] });

  const other = f.events.writer(plugin('other'), 'session');
  await expect(other.action('x', 'pause')).rejects.toMatchObject({ status: 404 });
  await expect(other.history('x')).rejects.toMatchObject({ status: 404 });
  await expect(writer.action('x', 'cancel' as never)).rejects.toMatchObject({ status: 400 });
  await expect(writer.action('', 'pause')).rejects.toMatchObject({ status: 400 });
  f.events.dispose();
  await expect(writer.history('x')).rejects.toMatchObject({ status: 409 });
});

it('reads one plugin events in every workspace and session from the global scope, with the latest fire', async () => {
  const f = await fixture();
  const foreign = createCalendarEventsService({
    root: f.root,
    owner: { workspaceId: 'other', sessionId: 'foreign' },
    validateAction: f.validateAction,
  });
  const here = await f.events.writer(plugin('p'), 'session').create('a', event);
  await foreign.writer(plugin('p'), 'workspace').create('b', event);
  await f.events.writer(plugin('other'), 'session').create('c', event);
  await f.store.runNow(here.id, Date.now());

  const sources = createCalendarSourcesService(f.root.scope);
  const listed = await sources.reader(plugin('p')).list();
  expect(listed.map((item) => [item.source?.externalId, item.owner.level])).toEqual(
    expect.arrayContaining([
      ['a', 'session'],
      ['b', 'workspace'],
    ]),
  );
  expect(listed).toHaveLength(2);
  expect(listed.find((item) => item.id === here.id)?.lastOccurrence).toMatchObject({ eventId: here.id });
  expect((await sources.reader(plugin('p')).history(here.id)).occurrences).toHaveLength(1);
  await expect(sources.reader(plugin('other')).history(here.id)).rejects.toMatchObject({ status: 404 });
  expect(() => sources.reader(plugin())).toThrow('poServer');

  // A workspace scope sees its own sessions, never another workspace.
  const workspace = createCalendarSourcesService(
    f.root.forOwner({ level: 'workspace', workspaceId: 'workspace' }).scope,
  );
  expect((await workspace.reader(plugin('p')).list()).map((item) => item.source?.externalId)).toEqual(['a']);
});
