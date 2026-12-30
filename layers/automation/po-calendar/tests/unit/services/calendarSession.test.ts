import { gateApproval, type PoApprovalRequest } from '@agimon-ai/po-core/approval';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { defineServiceContract, PoServerScope, type PoPluginToolExecution } from '@agimon-ai/po-core/serverPlugin';
import { PO_MODE_CATALOG_CONTRACT, type ModeCatalogService } from '@agimon-ai/po-mode';
import { PO_WAKE_RECORDS_SERVICE, type PoWakeRecordsService, type WakeProvider } from '@agimon-ai/po-wake/wakeRecords';
import { afterEach, expect, it, vi } from 'vitest';

import { createCalendarSessionState } from '../../../src/services/calendarSession';
import { draft, scopeFixture } from './calendarScopeTestSupport';

// Same id and scope as po-wake's PO_WAKE_RECORDS_CONTRACT, mirrored like the session service does.
const WAKE_RECORDS = defineServiceContract<PoWakeRecordsService>()(PO_WAKE_RECORDS_SERVICE, {
  scope: 'session',
  description: 'Wake records for the Calendar session test.',
});
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture(modes: string[] = [], codeMode = false) {
  const f = await scopeFixture();
  cleanup.push(() => f.store.close());
  const selection = { state: { mode: modes } };
  const changeSelection = vi.fn(async (input: { values: string[] }) => {
    selection.state['mode'] = input.values;
  });
  const setStatus = vi.fn();
  const listeners = new Set<() => void>();
  const restriction = { dispose: vi.fn() };
  const registerToolRestriction = vi.fn(() => restriction);
  const agent = {
    registerToolRestriction,
    context: { selection, client: { setStatus } },
    changeSelection,
    assertActive: vi.fn(),
    subscribeSelection(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as PoHeadlessHostService;
  const state = createCalendarSessionState(agent, f.root, {
    workspaceId: 'workspace',
    sessionId: 'session',
  });
  cleanup.push(() => state.onDispose());
  const scope = await PoServerScope.open('session');
  let definition: Parameters<ModeCatalogService['registerOwner']>[0] | undefined;
  const catalog = {
    registerOwner(value: Parameters<ModeCatalogService['registerOwner']>[0]) {
      definition = value;
      return { publish: vi.fn(), dispose: vi.fn() };
    },
  } as unknown as ModeCatalogService;
  await scope.bind(PO_MODE_CATALOG_CONTRACT, catalog);
  cleanup.push(() => scope.dispose());
  const registration = { dispose: vi.fn() };
  const register = vi.fn((_source: string, _namespace: PoCodemodeNamespace) => registration);
  if (codeMode)
    await scope.bind(PO_CODEMODE_CONTRACT, {
      register,
    } as unknown as PoCodemodeService);
  // The session root attaches its follows to the session scope; they stop when that scope closes.
  const detach = state.attach(scope);
  cleanup.push(async () => detach());
  const execution: PoPluginToolExecution = {
    cwd: '/repo',
    toolCallId: 'test',
    notify: vi.fn(),
    update: vi.fn(),
  };
  const invoke = (name: string, input: unknown = {}, signal?: AbortSignal) =>
    // Gated tools run only as an approved replay, which carries the review the gate saved.
    state.tools
      .find((t) => t.name === name)!
      .execute(
        name === 'calendar_schedule' && typeof input === 'object' && input !== null
          ? { ...input, calendarReview: {} }
          : input,
        { ...execution, signal },
      );
  return {
    ...f,
    state,
    serverScope: scope,
    register,
    registration,
    registerToolRestriction,
    restriction,
    selection,
    changeSelection,
    setStatus,
    listeners,
    mode: () => definition!,
    invoke,
    bindCalendar: () =>
      register.mock.calls[0]![1].bind({
        sessionId: 'session',
        signal: new AbortController().signal,
        onDispose: () => undefined,
      } as never) as Record<string, (...args: unknown[]) => Promise<unknown>>,
    launchers: state.launchers,
    execution,
  };
}
it('converts built-in loop aliases to durable schedules but keeps custom closures in the registry', async () => {
  const f = await fixture([], true);
  const calendar = f.bindCalendar();
  f.setNow(Date.now());
  const stop = vi.fn();
  const launch = vi.fn(async ({ instanceId }: { instanceId: string }) => ({
    instanceId,
    stop,
  }));
  f.launchers.register({
    id: 'custom',
    source: 'test',
    label: 'Custom closure',
    inputSchema: { type: 'object' },
    launch,
  });
  await calendar['loopStart']!(
    { launcherId: 'po.default', input: { prompt: 'Repeat', intervalSeconds: 60 } },
    { calendarReview: {} },
  );
  await calendar['loopStart']!(
    { launcherId: 'po.cron', input: { prompt: 'Daily', cron: '0 9 * * *', timezone: 'America/New_York' } },
    { calendarReview: {} },
  );
  await calendar['loopStart']!({ launcherId: 'custom', instanceId: 'closure', input: {} }, { calendarReview: {} });
  const events = await f.store.list();
  expect(events).toHaveLength(2);
  expect(events.map((e) => e.schedule)).toEqual(
    expect.arrayContaining([
      { kind: 'interval', seconds: 60 },
      { kind: 'cron', expr: '0 9 * * *', tz: 'America/New_York' },
    ]),
  );
  for (const event of events) {
    expect(event.owner).toEqual(f.session.owner);
    expect(event.target).toEqual(draft.target);
  }
  expect(f.launchers.listInstances()).toEqual([expect.objectContaining({ instanceId: 'closure' })]);
  expect(launch).toHaveBeenCalledWith(expect.objectContaining({ interactive: false }));
  const listed = (await calendar['loopList']!()) as {
    instances: unknown[];
  };
  expect(listed.instances).toHaveLength(3);
  await calendar['loopStop']!({ instanceId: events[0]!.id });
  expect((await f.store.get(events[0]!.id))?.status).toBe('cancelled');
  expect(stop).not.toHaveBeenCalled();
  await f.state.onDispose();
  expect(stop).toHaveBeenCalledOnce();
  expect((await f.store.get(events[1]!.id))?.status).toBe('active');
});
it('supports command actions and legacy stop, including schedules outside the visible date range', async () => {
  const f = await fixture();
  f.setNow(Date.now());
  const event = await f.session.create({
    ...draft,
    schedule: { kind: 'once', at: Date.now() + 100 * 86400000, tz: 'UTC' },
  });
  expect((await f.invoke('calendar_list')).details).toMatchObject({
    events: [{ id: event.id }],
  });
  for (const [action, status] of [
    ['pause', 'paused'],
    ['resume', 'active'],
  ] as const) {
    await f.state.command.execute(`${action} ${event.id}`, f.execution);
    expect((await f.store.get(event.id))?.status).toBe(status);
  }
  await f.state.command.execute(`run-now ${event.id}`, f.execution);
  expect(f.scheduler.runNow).toHaveBeenCalledWith(event.id);
  await f.state.command.execute(`stop ${event.id}`, f.execution);
  expect((await f.store.get(event.id))?.status).toBe('cancelled');
  await expect(f.state.command.execute('nonsense', f.execution)).rejects.toThrow('Usage');
  expect(f.execution.notify).toHaveBeenCalledTimes(4);
});
it('enforces input, cancellation and session ownership without a mode', async () => {
  const f = await fixture(['calendar']);
  await f.state.onStart();
  await expect(
    f.invoke('calendar_schedule', {
      ...draft,
      target: { kind: 'existingSession', sessionId: 'sibling' },
    }),
  ).rejects.toMatchObject({ status: 403 });
  const sibling = await f.scope({ level: 'session', workspaceId: 'workspace', sessionId: 'sibling' }).create({
    ...draft,
    target: { kind: 'existingSession', sessionId: 'sibling' },
  });
  await expect(f.invoke('calendar_cancel', { id: sibling.id })).rejects.toMatchObject({ status: 404 });
  await expect(f.invoke('calendar_list', { owner: 'global' })).rejects.toMatchObject({ status: 400 });
  await expect(f.invoke('calendar_list', { sessionId: 'sibling' })).resolves.toMatchObject({
    details: {
      events: [{ id: sibling.id, view: 'busy', owner: { sessionId: 'sibling' } }],
    },
  });
  const coordinated = vi.spyOn(f.root, 'coordinationOwner');
  coordinated.mockReturnValue({ level: 'workspace', workspaceId: 'workspace' });
  await expect(f.invoke('calendar_list', { sessionId: 'sibling' })).resolves.toMatchObject({
    details: {
      events: [{ id: sibling.id, view: 'full', prompt: draft.prompt }],
    },
  });
  // Repository reporting does not widen the workspace owner Calendar resolves for a coordinator.
  const member = await f.scope({ level: 'session', workspaceId: 'other', sessionId: 'foreign' }).create({
    ...draft,
    target: { kind: 'existingSession', sessionId: 'foreign' },
  });
  await expect(
    f.root.coordinated!({ workspaceId: 'workspace', sessionId: 'session' }, member.id),
  ).resolves.toBeUndefined();
  await expect(f.invoke('calendar_cancel', { id: member.id })).rejects.toMatchObject({ status: 404 });
  expect((await f.store.get(member.id))?.status).toBe('active');
  await expect(f.invoke('calendar_schedule', draft, AbortSignal.abort())).rejects.toThrow();
  f.selection.state['mode'] = [];
  await expect(f.invoke('calendar_list')).resolves.toBeDefined();
});
it('publishes layer status without changing selections or cancelling saved events', async () => {
  const f = await fixture([]);
  await f.state.onStart();
  expect(f.setStatus).toHaveBeenLastCalledWith('po-calendar', 'Calendar ready');
  expect(f.selection.state['mode']).toEqual([]);
  expect(f.mode()).toBeUndefined();
  const event = await f.session.create(draft);
  await f.state.onDispose();
  expect(f.setStatus).toHaveBeenLastCalledWith('po-calendar', undefined);
  expect((await f.store.get(event.id))?.status).toBe('active');
  await expect(f.invoke('calendar_list')).rejects.toThrow('closed');
});
it('rejects invalid compatibility calls and stops custom instances explicitly', async () => {
  const f = await fixture([], true);
  const calendar = f.bindCalendar();
  await expect(f.invoke('calendar_cancel', {})).rejects.toThrow();
  await expect(
    calendar['loopStart']!(
      { launcherId: 'po.default', instanceId: 'chosen', input: { prompt: 'Hi', intervalSeconds: 60 } },
      { calendarReview: {} },
    ),
  ).rejects.toThrow('Omit instanceId');
  for (const [name, input] of [
    ['loopStart', {}],
    ['loopStop', {}],
    ['loopStart', { launcherId: 'po.default', input: { prompt: '', intervalSeconds: 1 } }],
    ['loopStart', { launcherId: 'po.cron', input: { prompt: 'Check', cron: '* * * * * *' } }],
  ] as const)
    await expect(
      name === 'loopStart' ? calendar[name]!(input, { calendarReview: {} }) : calendar[name]!(input),
    ).rejects.toThrow();
  const stop = vi.fn();
  f.launchers.register({
    id: 'custom',
    source: 'test',
    label: 'Custom',
    inputSchema: { type: 'object' },
    launch: async ({ instanceId }) => ({ instanceId, stop }),
  });
  await calendar['loopStart']!({ launcherId: 'custom', instanceId: 'closure', input: {} }, { calendarReview: {} });
  expect(await calendar['loopStop']!({ instanceId: 'closure', reason: 'Finished' })).toEqual({
    stopped: true,
  });
  expect(stop).toHaveBeenCalledExactlyOnceWith('Finished');
  expect(await calendar['loopStop']!({ instanceId: 'missing' })).toEqual({ stopped: false });
  await f.state.command.execute('', f.execution);
  expect(f.execution.notify).toHaveBeenCalledWith({
    body: '[]',
    level: 'info',
  });
});

it('registers the namespace and withdraws all four direct tools only while code mode is bound', async () => {
  const f = await fixture([], true);
  // calendarAdmin registers once beside it in normal mode.
  expect(f.register.mock.calls.map((call) => call[1].name)).toEqual(['calendar', 'calendarAdmin']);
  expect(f.register.mock.calls[1]![1]).toMatchObject({ access: { caller: 'main' } });
  const namespace = f.register.mock.calls[0]![1];
  expect(namespace.name).toBe('calendar');
  expect(f.registerToolRestriction).toHaveBeenCalledWith({
    excludedTools: ['calendar_schedule', 'calendar_list', 'calendar_cancel', 'calendar_update'],
  });

  const fallback = await fixture();
  expect(fallback.register).not.toHaveBeenCalled();
  expect(fallback.registerToolRestriction).not.toHaveBeenCalled();
  await f.serverScope.dispose();
  // Both calendar and calendarAdmin registrations are released.
  expect(f.registration.dispose).toHaveBeenCalledTimes(2);
  expect(f.restriction.dispose).toHaveBeenCalledOnce();
  expect(fallback.state.tools.every((tool) => !tool.when)).toBe(true);
  await expect(fallback.invoke('calendar_list')).resolves.toMatchObject({
    details: { events: [] },
  });
});

it('registers its wake provider only while a trusted assistant session publishes wake records', async () => {
  const f = await fixture();
  const providers: WakeProvider[] = [];
  const unregister = vi.fn();
  await f.serverScope.bind(WAKE_RECORDS, {
    register: (provider: WakeProvider) => {
      providers.push(provider);
      return unregister;
    },
  });
  await vi.waitFor(() => expect(providers).toHaveLength(1));
  // Without the root's schedule the answer is unknown, never empty (calendarWake.test.ts covers real records).
  await expect(providers[0]!.records(Date.now(), 60_000)).rejects.toThrow('Calendar schedule is unavailable.');
  await f.serverScope.dispose();
  expect(unregister).toHaveBeenCalledOnce();
});

it('reviews and replays the direct schedule tool with the exact saved input', async () => {
  const f = await fixture();
  const tool = f.state.tools.find(({ name }) => name === 'calendar_schedule')!;
  const input = {
    title: 'Weekly planning brief',
    schedule: { kind: 'cron', expr: '0 9 * * 1', tz: 'Australia/Sydney' },
    target: { kind: 'existingSession', sessionId: 'session' },
    prompt: 'Summarise\n  open tasks.',
  };
  const submit = vi.fn(async (_request: PoApprovalRequest) => ({
    id: 'reviewed-event',
  }));
  // Po's own schedule runs unasked after Q2, so force the prompt to exercise the review and replay path.
  const { applies: _ownRunsUnasked, ...asking } = tool.approval!;
  const registration = await gateApproval({
    policy: asking,
    operation: { kind: 'tool', name: tool.name },
    input,
    arguments: input,
    sessionId: 'session',
    toolCallId: 'test',
    service: { submit, registerExecutor: () => () => undefined },
  });
  expect(registration).toMatchObject({ ok: false, pending: true });
  expect(await f.store.list()).toEqual([]);
  const [{ description, input: reviewed }] = submit.mock.calls[0]!;
  expect(description).toMatchObject({
    title: input.title,
    content: input.prompt,
    details: expect.arrayContaining([
      {
        label: 'Schedule',
        value: 'Every Monday at 9:00 am (Australia/Sydney)',
      },
    ]),
  });
  // Unreviewed, only a widening input is refused now (Q2); a plain own schedule would run.
  await expect(tool.execute({ ...input, assignment: { profile: 'p' } }, f.execution)).rejects.toThrow(
    'review details are missing',
  );
  await tool.execute(reviewed, f.execution);
  expect(await f.store.list()).toEqual([expect.objectContaining({ prompt: input.prompt, schedule: input.schedule })]);
});
it('requires human approval only for scheduling tools and namespace writes', async () => {
  const f = await fixture([], true);
  const policies = f.register.mock.calls[0]![1].approval!;
  expect(Object.keys(policies)).toEqual([
    'create',
    'update',
    'cancel',
    'pause',
    'resume',
    'runNow',
    'loopStart',
    'hostUpdate',
    'hostAction',
  ]);
  for (const policy of Object.values(policies)) expect(policy.requirement).toBe('human');
  // Only another owner's event asks for the actions; an update asks for everyone.
  for (const name of ['cancel', 'pause', 'resume', 'runNow'] as const) expect(policies[name]!.applies).toBeDefined();
  expect(policies['update']!.applies).toBeDefined();
  for (const tool of f.state.tools) {
    expect(tool.approval?.requirement).toBe(
      ['calendar_schedule', 'calendar_update', 'calendar_cancel'].includes(tool.name) ? 'human' : undefined,
    );
  }
});

async function coordinatorFixture() {
  const f = await fixture();
  f.setNow(Date.now());
  const sibling = f.scope({
    level: 'session',
    workspaceId: 'workspace',
    sessionId: 'sibling',
  });
  const peer = await sibling.create({
    ...draft,
    target: { kind: 'existingSession', sessionId: 'sibling' },
  });
  const role = vi.spyOn(f.root, 'coordinationOwner');
  role.mockReturnValue({ level: 'workspace', workspaceId: 'workspace' });
  const submit = vi.fn(async (_request: PoApprovalRequest) => ({
    id: 'approval',
  }));
  const tool = (name: string) => f.state.tools.find((entry) => entry.name === name)!;
  /** Admits a direct tool call the way the host does, returning the saved input an approval would replay. */
  const gate = async (name: string, input: unknown) => {
    const result = await gateApproval({
      policy: tool(name).approval,
      operation: { kind: 'tool', name },
      input,
      arguments: input,
      sessionId: 'session',
      toolCallId: 'test',
      service: { submit, registerExecutor: () => () => undefined },
    });
    return { result, saved: submit.mock.calls.at(-1)?.[0] };
  };
  const replay = (name: string, saved: PoApprovalRequest | undefined) => tool(name).execute(saved!.input, f.execution);
  return { ...f, peer, role, submit, gate, replay, sibling, tool };
}

it('asks before a coordinator cancels another session’s event, then cancels exactly that event once', async () => {
  const f = await coordinatorFixture();
  const { result, saved } = await f.gate('calendar_cancel', { id: f.peer.id });
  expect(result).toMatchObject({ ok: false, pending: true });
  // The owner reads by the names this session can see (I17), not raw ids.
  expect(saved?.description.details).toEqual(
    expect.arrayContaining([{ label: 'Owner', value: expect.stringMatching(/^Session .+ \(workspace .+\)$/) }]),
  );
  expect(saved?.description.ownerOnly).toBeUndefined();
  expect((await f.store.get(f.peer.id))?.status).toBe('active');
  await f.replay('calendar_cancel', saved);
  expect((await f.store.get(f.peer.id))?.status).toBe('cancelled');
  expect(f.abort).toHaveBeenCalledWith(f.peer.id);
  await expect(f.replay('calendar_cancel', saved)).rejects.toThrow('reviewed');
  expect(await f.store.list()).toHaveLength(1);
});

it('refuses a regular session, and a forged review, without asking or changing the event', async () => {
  const f = await coordinatorFixture();
  f.role.mockReturnValue(undefined);
  await expect(f.gate('calendar_cancel', { id: f.peer.id })).resolves.toMatchObject({
    result: {
      ok: false,
      reason: expect.stringContaining('not one this session can change'),
    },
  });
  expect(f.submit).not.toHaveBeenCalled();
  const forged = {
    id: f.peer.id,
    calendarReview: {
      revision: f.peer.revision,
      eventId: f.peer.id,
      owner: f.peer.owner,
    },
  };
  await expect(f.tool('calendar_cancel').execute(forged, f.execution)).rejects.toThrow('no longer coordinates');
  f.role.mockReturnValue({ level: 'workspace', workspaceId: 'workspace' });
  await expect(f.gate('calendar_cancel', forged)).resolves.toMatchObject({
    result: { ok: false },
  });
  expect(f.submit).not.toHaveBeenCalled();
  expect((await f.store.get(f.peer.id))?.status).toBe('active');
});

it('refuses an approved change after the role is lost or the event moved on, leaving it untouched', async () => {
  const f = await coordinatorFixture();
  const lost = (
    await f.gate('calendar_update', {
      id: f.peer.id,
      patch: { title: 'Renamed' },
    })
  ).saved;
  f.role.mockReturnValue(undefined);
  await expect(f.replay('calendar_update', lost)).rejects.toThrow('no longer coordinates');
  f.role.mockReturnValue({ level: 'workspace', workspaceId: 'workspace' });
  await f.sibling.update(f.peer.id, { title: 'Owner edit' });
  await expect(f.replay('calendar_update', lost)).rejects.toThrow('changed after it was reviewed');
  expect((await f.store.get(f.peer.id))?.title).toBe('Owner edit');
  const cancel = (await f.gate('calendar_cancel', { id: f.peer.id })).saved;
  await f.sibling.update(f.peer.id, { title: 'Moved again' });
  await expect(f.replay('calendar_cancel', cancel)).rejects.toThrow('changed after it was reviewed');
  expect((await f.store.get(f.peer.id))?.status).toBe('active');
});

it('applies a reviewed coordinator update through the saved owner and keeps the patch from inheriting this session', async () => {
  const f = await coordinatorFixture();
  const { result, saved } = await f.gate('calendar_update', {
    id: f.peer.id,
    patch: { prompt: 'Coordinated' },
  });
  expect(result).toMatchObject({ pending: true });
  expect(saved?.description.details).toEqual(expect.arrayContaining([{ label: 'Owner', value: expect.any(String) }]));
  await f.replay('calendar_update', saved);
  expect(await f.store.get(f.peer.id)).toMatchObject({
    prompt: 'Coordinated',
    owner: f.peer.owner,
    revision: f.peer.revision + 1,
  });
  // A target that leans on this session's ids is refused rather than filled in.
  await expect(
    f.gate('calendar_update', {
      id: f.peer.id,
      patch: { target: { kind: 'existingSession' } },
    }),
  ).resolves.toMatchObject({
    result: { ok: false },
  });
});

it('keeps own-event behaviour after Q2: an own update and a cancel both run without asking', async () => {
  const f = await coordinatorFixture();
  f.role.mockReturnValue(undefined);
  const own = await f.session.create(draft);
  await expect(f.gate('calendar_update', { id: own.id, patch: { title: 'Mine' } })).resolves.toMatchObject({
    result: { ok: true },
  });
  // Widening the event's power still asks.
  await expect(
    f.gate('calendar_update', { id: own.id, patch: { assignment: { profile: 'admin' } } }),
  ).resolves.not.toMatchObject({ result: { ok: true } });
  await expect(f.gate('calendar_cancel', { id: own.id })).resolves.toMatchObject({ result: { ok: true } });
  await f.invoke('calendar_cancel', { id: own.id });
  expect((await f.store.get(own.id))?.status).toBe('cancelled');
});

it('never runs, pauses or stops another session’s event unreviewed through the namespace, command or aliases', async () => {
  const f = await fixture([], true);
  const sibling = f.scope({
    level: 'session',
    workspaceId: 'workspace',
    sessionId: 'sibling',
  });
  const peer = await sibling.create({
    ...draft,
    target: { kind: 'existingSession', sessionId: 'sibling' },
  });
  vi.spyOn(f.root, 'coordinationOwner').mockReturnValue({
    level: 'workspace',
    workspaceId: 'workspace',
  });
  const policies = f.register.mock.calls[0]![1].approval!;
  const submit = vi.fn(async (_request: PoApprovalRequest) => ({
    id: 'approval',
  }));
  const service = { submit, registerExecutor: () => () => undefined };
  const admit = (name: string, policy: (typeof policies)[string]) =>
    gateApproval({
      policy,
      operation: { kind: 'codemode', name },
      input: peer.id,
      arguments: [peer.id],
      argumentFormat: 'positional',
      sessionId: 'session',
      toolCallId: 'test',
      service,
    });
  await expect(admit('calendar.pause', policies['pause']!)).resolves.toMatchObject({ ok: false, pending: true });
  await expect(admit('calendar.resume', policies['resume']!)).resolves.toMatchObject({ ok: false, pending: true });
  // run now has no atomic revision guard, so it is refused before anyone is asked.
  await expect(admit('calendar.runNow', policies['runNow']!)).resolves.toMatchObject({
    ok: false,
    reason: expect.stringContaining('cannot be reviewed against the event revision'),
  });
  expect(submit).toHaveBeenCalledTimes(2);
  const calendar = f.register.mock.calls[0]![1].bind({
    sessionId: 'session',
    signal: new AbortController().signal,
    onDispose: () => undefined,
  } as never) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const marker = {
    calendarReview: {
      revision: peer.revision,
      eventId: peer.id,
      owner: peer.owner,
    },
  };
  // A reviewed run-now is refused on replay as well.
  await expect(calendar['runNow']!(peer.id, marker)).rejects.toThrow('not available');
  expect(f.scheduler.runNow).not.toHaveBeenCalled();
  // Alias, command and an unreviewed call stay inside this session's own events.
  expect(await calendar['loopStop']!({ instanceId: peer.id })).toEqual({ stopped: false });
  await expect(f.state.command.execute(`cancel ${peer.id}`, f.execution)).rejects.toMatchObject({ status: 404 });
  await expect(calendar['cancel']!(peer.id)).rejects.toMatchObject({
    status: 404,
  });
  expect((await f.store.get(peer.id))?.status).toBe('active');
  // An approved pause applies once to that event only.
  await calendar['pause']!(peer.id, {
    calendarReview: {
      revision: peer.revision,
      eventId: peer.id,
      owner: peer.owner,
    },
  });
  expect((await f.store.get(peer.id))?.status).toBe('paused');
});

it('offers host inventory only to the Home coordinator, labels it incomplete and refuses every other host', async () => {
  const f = await fixture([], true);
  const root = f.root as unknown as { hostId?: () => string | undefined };
  root.hostId = () => 'home-host';
  const calendar = f.register.mock.calls[0]![1].bind({
    sessionId: 'session',
    signal: new AbortController().signal,
    onDispose: () => undefined,
  } as never) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const role = vi.spyOn(f.root, 'coordinationOwner');
  role.mockReturnValue(undefined);
  await expect(calendar['hosts']!()).rejects.toThrow('Only the Home coordinator');
  await expect(calendar['list']!({ hostId: 'home-host' })).rejects.toThrow('Only the Home coordinator');
  role.mockReturnValue({ level: 'workspace', workspaceId: 'workspace' });
  await expect(calendar['hosts']!()).rejects.toThrow('Only the Home coordinator');
  role.mockReturnValue({ level: 'global' });
  await expect(calendar['hosts']!()).resolves.toMatchObject({
    complete: false,
    hosts: [{ hostId: 'home-host', local: true }],
    remote: { available: false },
  });
  await expect(calendar['list']!({ hostId: 'home-host' })).resolves.toMatchObject({ events: expect.any(Array) });
  await expect(calendar['list']!({ hostId: 'other-host' })).rejects.toThrow('No authorized same-owner transport');
});

it('never lets a host argument on update or cancel apply to this host', async () => {
  const f = await fixture([], true);
  const sibling = f.scope({
    level: 'session',
    workspaceId: 'workspace',
    sessionId: 'sibling',
  });
  const peer = await sibling.create({
    ...draft,
    target: { kind: 'existingSession', sessionId: 'sibling' },
  });
  const calendar = f.register.mock.calls[0]![1].bind({
    sessionId: 'session',
    signal: new AbortController().signal,
    onDispose: () => undefined,
  } as never) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const marker = {
    calendarReview: {
      revision: peer.revision,
      eventId: peer.id,
      owner: peer.owner,
    },
  };
  await expect(calendar['cancel']!(peer.id, { hostId: 'other-host' }, marker)).rejects.toThrow('another host');
  await expect(calendar['update']!(peer.id, { title: 'x' }, { hostId: 'other-host' }, marker)).rejects.toThrow(
    'another host',
  );
  expect((await f.store.get(peer.id))?.status).toBe('active');
});

it('addresses another owned host only through the pair, with a fresh review for each change', async () => {
  const f = await fixture([], true);
  const principal = { issuer: 'https://identity.example', subject: 'person' };
  const remote = {
    id: 'remote-event',
    revision: 4,
    title: 'Remote',
    schedule: { kind: 'interval', seconds: 60, tz: 'UTC' },
    target: { kind: 'existingSession', sessionId: 'far', hostId: 'host-b' },
    owner: { level: 'session', workspaceId: 'w', sessionId: 'far' },
    prompt: 'go',
    status: 'active',
  };
  const hostPair = {
    hosts: vi.fn(async () => [{ hostId: 'host-b' }]),
    list: vi.fn(async () => ({ events: [] })),
    get: vi.fn(async () => remote),
    update: vi.fn(async () => ({ ...remote, revision: 5 })),
    action: vi.fn(async () => ({ ...remote, revision: 5, status: 'paused' })),
    handle: vi.fn(),
  };
  const root = f.root as unknown as { hostId?: () => string; hostPair?: unknown };
  root.hostId = () => 'home-host';
  root.hostPair = hostPair;
  const role = vi.spyOn(f.root, 'coordinationOwner');
  role.mockReturnValue({ level: 'global', principal });
  const registered = f.register.mock.calls[0]![1];
  const calendar = registered.bind({
    sessionId: 'session',
    signal: new AbortController().signal,
    onDispose: () => undefined,
  } as never) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  await expect(calendar['hosts']!()).resolves.toMatchObject({
    hosts: [
      { hostId: 'home-host', local: true },
      { hostId: 'host-b', local: false },
    ],
    remote: { available: true },
  });
  await calendar['list']!({ hostId: 'host-b', limit: 5 });
  expect(hostPair.list).toHaveBeenCalledWith(principal, 'host-b', { limit: 5 });
  // Each change is its own approval: the resolved call carries host, event, owner and revision.
  const policy = registered.approval!['hostUpdate']!;
  const resolved = (await policy.resolve!(['host-b', 'remote-event', { title: 'Moved' }] as never)) as unknown[];
  const marker = resolved.at(-1) as { calendarReview: Record<string, unknown> };
  expect(marker.calendarReview).toMatchObject({ hostId: 'host-b', eventId: 'remote-event', revision: 4 });
  await calendar['hostUpdate']!(...resolved);
  expect(hostPair.update).toHaveBeenCalledWith(principal, 'host-b', 'remote-event', { title: 'Moved' }, 4);
  // A review for one host never sends to another, and no review means nothing runs.
  await expect(calendar['hostUpdate']!('host-c', 'remote-event', { title: 'x' }, marker)).rejects.toThrow(
    'review details',
  );
  await expect(calendar['hostUpdate']!('host-b', 'remote-event', { title: 'x' })).rejects.toThrow('review details');
  await expect(calendar['hostAction']!('host-b', 'remote-event', 'run-now', marker)).rejects.toThrow();
  // Losing the Home coordinator role stops a reviewed replay at once, and nothing falls back to this host.
  role.mockReturnValue(undefined);
  await expect(calendar['hostUpdate']!(...resolved)).rejects.toThrow('Home coordinator');
  await expect(calendar['list']!({ hostId: 'host-b' })).rejects.toThrow('Home coordinator');
  expect(hostPair.update).toHaveBeenCalledTimes(1);
  role.mockReturnValue({ level: 'global', principal });
  const act = (await registered.approval!['hostAction']!.resolve!([
    'host-b',
    'remote-event',
    'pause',
  ] as never)) as unknown[];
  await calendar['hostAction']!(...act);
  expect(hostPair.action).toHaveBeenCalledWith(principal, 'host-b', 'remote-event', 'pause', 4);
  hostPair.list.mockRejectedValueOnce(new Error('No current Calendar host pair consent covers this.'));
  await expect(calendar['list']!({ hostId: 'host-b' })).rejects.toThrow('No current Calendar host pair consent');
});

it('keeps the active PROFILE_RUNTIME binding when a stale binding unbinds (A -> B -> unbind A)', async () => {
  const f = await fixture();
  const callbacks: Record<string, ((value: unknown) => (() => void) | void)[]> = {};
  const fakeScope = {
    level: 'session' as const,
    resolve: () => undefined,
    follow: (contract: { key: string }, onBind: (value: unknown) => (() => void) | void) => {
      (callbacks[contract.key] ??= []).push(onBind);
      return () => undefined;
    },
    provide: async () => async () => undefined,
    own: () => undefined,
  };
  const detach = f.state.attach(fakeScope as never);
  cleanup.push(async () => detach());
  const profileId = (await import('@agimon-ai/po-profile')).PROFILE_RUNTIME_SERVICE;
  const onProfile = callbacks[profileId]?.[0];
  expect(onProfile).toBeDefined();
  const readA = vi.fn(() => ({ profileName: 'profile-a', generation: 1, signal: new AbortController().signal }));
  const readB = vi.fn(() => ({ profileName: 'profile-b', generation: 2, signal: new AbortController().signal }));
  const profileA = { readSelection: readA, ready: async () => ({ ok: true }) };
  const profileB = { readSelection: readB, ready: async () => ({ ok: true }) };
  const stopA = onProfile!(profileA);
  const stopB = onProfile!(profileB);
  stopA?.();
  await f.invoke('calendar_schedule', draft);
  expect(readB).toHaveBeenCalled();
  expect(readA).not.toHaveBeenCalled();
  stopB?.();
});
