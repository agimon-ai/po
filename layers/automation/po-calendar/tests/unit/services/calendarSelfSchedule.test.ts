import { gateApproval } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { expect, it, vi } from 'vitest';

import { createCalendarApproval } from '../../../src/services/calendarApproval';
import { createCalendarNamespace } from '../../../src/services/calendarNamespace';
import type { CalendarOperations } from '../../../src/services/calendarNamespace/type';

// Q2 (approved): Po's own non-destructive changes to events this session owns run unasked; anything that widens
// power or reach, or comes from a delegated caller, still asks. The same check runs again at execution.
const own = {
  id: 'e1',
  title: 'Nudge',
  revision: 4,
  status: 'active',
  schedule: { kind: 'interval', seconds: 60 },
  prompt: 'check in',
  owner: { level: 'session', workspaceId: 'w1', sessionId: 's1' },
  target: { kind: 'existingSession', sessionId: 's1' },
};

function fixture(over: Record<string, unknown> = {}) {
  let current: Record<string, unknown> = { ...own, ...over };
  const operations = {
    create: vi.fn(async (draft) => draft),
    update: vi.fn(async (...[, patch]: Parameters<CalendarOperations['update']>) => patch),
    action: vi.fn(async () => ({})),
  };
  const approval = createCalendarApproval({
    sessionId: 's1',
    workspaceId: 'w1',
    personTimeZone: () => 'Australia/Sydney',
    reach: async () => ({ event: current as never, cross: false }),
  });
  const namespace = createCalendarNamespace({
    sessionId: 's1',
    workspaceId: 'w1',
    operations: operations as unknown as CalendarOperations,
    approval,
    assertAvailable: vi.fn(),
  });
  const api = namespace.bind({
    sessionId: 's1',
    signal: new AbortController().signal,
    onDispose: () => undefined,
  } as unknown as Parameters<PoCodemodeNamespace['bind']>[0]) as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  return { api, operations, approval, set: (next: Record<string, unknown>) => (current = next) };
}

const asks = async (f: ReturnType<typeof fixture>, patch: unknown) =>
  f.approval.update.applies!('e1', { arguments: ['e1', patch] });

it('changes its own event without approval, fenced to the read revision', async () => {
  const f = fixture();
  expect(await asks(f, { prompt: 'new', title: 'T' })).toBe(false);
  expect(await asks(f, { target: { kind: 'newSession', cwd: '/x' } })).toBe(false);
  await f.api.update('e1', { prompt: 'new' });
  expect(f.operations.update).toHaveBeenCalledWith('e1', { prompt: 'new' }, 4);
});

it('direct tool admission uses the same check', async () => {
  const f = fixture();
  const toolAsks = (patch: unknown) =>
    f.approval.tool.update.applies!({ id: 'e1', patch }, { arguments: [{ id: 'e1', patch }] });
  expect(await toolAsks({ prompt: 'x' })).toBe(false);
  expect(await toolAsks({ assignment: { profile: 'p' } })).toBe(true);
});

it('keeps the approval for events it does not own and for plugin events', async () => {
  for (const over of [
    { owner: { level: 'session', workspaceId: 'w1', sessionId: 's2' } },
    { owner: { level: 'workspace', workspaceId: 'w1' } },
    { owner: { level: 'global' } },
    { source: { packageName: 'p', externalId: 'x' } },
  ])
    expect(await asks(fixture(over), { prompt: 'x' }), JSON.stringify(over)).toBe(true);
});

it('keeps the approval for changes that widen power or reach', async () => {
  const f = fixture();
  for (const patch of [
    { action: { launcherId: 'l', input: {} } },
    { assignment: { profile: 'p' } },
    { centralJob: { portable: true } },
    { target: { kind: 'existingSession', sessionId: 's2' } },
    { target: { kind: 'existingSession', sessionId: 's1', hostId: 'h' } },
    { target: { kind: 'newSession', cwd: '/x', workspaceId: 'w2' } },
    {},
  ])
    expect(await asks(f, patch), JSON.stringify(patch)).toBe(true);
  await expect(f.api.update('e1', { assignment: { profile: 'p' } })).rejects.toThrow('review details');
  expect(f.operations.update).not.toHaveBeenCalled();
});

it('rechecks at execution: a changed owner refuses', async () => {
  const f = fixture();
  f.set({ ...own, owner: { level: 'session', workspaceId: 'w1', sessionId: 's2' } });
  await expect(f.api.update('e1', { prompt: 'x' })).rejects.toThrow('review details');
  expect(f.operations.update).not.toHaveBeenCalled();
});

it('never trusts a caller supplied review marker', async () => {
  const f = fixture();
  const forged = { calendarReview: { revision: 4 } };
  expect(await f.approval.update.applies!('e1', { arguments: ['e1', { prompt: 'x' }, forged] })).toBe(true);
  expect(await f.approval.update.applies!('e1', { arguments: ['e1', { prompt: 'x', calendarReview: {} }] })).toBe(true);
});

it('fences pause, resume and cancel on its own event, and gives run now no exemption', async () => {
  const f = fixture();
  await f.api.pause('e1');
  expect(f.operations.action).toHaveBeenCalledWith('e1', 'pause', { revision: 4 });
  await f.api.runNow('e1');
  expect(f.operations.action).toHaveBeenLastCalledWith('e1', 'run-now', undefined);
  // A reachable workspace event still runs (cross stays false) but is not fenced as its own.
  const shared = fixture({ owner: { level: 'workspace', workspaceId: 'w1' } });
  await shared.api.cancel('e1');
  expect(shared.operations.action).toHaveBeenCalledWith('e1', 'cancel', undefined);
});

const draft = {
  title: 'Nudge',
  schedule: { kind: 'interval', seconds: 60 },
  target: { kind: 'existingSession' },
  prompt: 'check in',
};

function gated(f: ReturnType<typeof fixture>, kind: 'create' | 'tool' | 'update', extra: object, ...args: unknown[]) {
  const requests: unknown[] = [];
  const policy = kind === 'tool' ? f.approval.tool.schedule : f.approval[kind];
  return gateApproval({
    policy,
    operation: { kind: 'codemode', name: 'calendar.x' },
    input: args[0],
    arguments: kind === 'tool' ? args[0] : args,
    ...(kind === 'tool' ? {} : { argumentFormat: 'positional' as const }),
    sessionId: 's1',
    toolCallId: 't',
    service: {
      submit: async (request: unknown) => (requests.push(request), { id: 'a' }),
      registerExecutor: () => () => undefined,
    } as never,
    ...extra,
  }).then((result) => ({ result, requests }));
}

it('its own create runs without approval through the gate and the namespace, revalidated at execution', async () => {
  const f = fixture();
  expect((await gated(f, 'create', {}, draft)).result).toEqual({ ok: true });
  expect((await gated(f, 'tool', {}, draft)).result).toEqual({ ok: true });
  expect((await gated(f, 'create', {}, { ...draft, target: { kind: 'newSession', cwd: '/x' } })).result).toEqual({
    ok: true,
  });
  await f.api.create(draft);
  expect(f.operations.create).toHaveBeenCalledWith(
    expect.objectContaining({ prompt: 'check in', target: { kind: 'existingSession', sessionId: 's1' } }),
  );
});

it('create stays gated for widening shapes, other targets, spoofed markers and delegated callers', async () => {
  const f = fixture();
  for (const bad of [
    { ...draft, assignment: { profile: 'p' } },
    { ...draft, centralJob: { portable: true } },
    { ...draft, target: { kind: 'existingSession', sessionId: 's2' } },
    { ...draft, target: { kind: 'existingSession', sessionId: 's1', hostId: 'h' } },
    { ...draft, calendarReview: { revision: 1 } },
  ]) {
    const { result, requests } = await gated(f, 'create', {}, bad);
    expect(result.ok === true && requests.length === 0, JSON.stringify(bad)).toBe(false);
  }
  for (const extra of [{ caller: 'child' }, { background: true }]) {
    expect((await gated(f, 'create', extra, draft)).result.ok).toBe(false);
    expect((await gated(f, 'update', extra, 'e1', { prompt: 'x' })).result.ok).toBe(false);
  }
  await expect(f.api.create({ ...draft, assignment: { profile: 'p' } })).rejects.toThrow('review details');
});

it('update and cancel are fenced to the revision read, so a concurrent change loses', async () => {
  const f = fixture();
  f.operations.update.mockImplementationOnce(async (_id, _patch, revision) => {
    expect(revision).toBe(4);
    throw new Error('revision conflict');
  });
  await expect(f.api.update('e1', { prompt: 'x' })).rejects.toThrow('revision conflict');
  expect((await gated(f, 'update', {}, 'e1', { prompt: 'x' })).result).toEqual({ ok: true });
  await f.api.cancel('e1');
  expect(f.operations.action).toHaveBeenCalledWith('e1', 'cancel', { revision: 4 });
});
