import { gateApproval, type PoApprovalRequest, type PoApprovalService } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { formatMessage } from '@agimon-ai/po-core/locale';
import { expect, it, vi } from 'vitest';

import { createCalendarApproval } from '../../../src/services/calendarApproval';
import type { CalendarApprovalOptions } from '../../../src/services/calendarApproval/type';
import { createCalendarNamespace } from '../../../src/services/calendarNamespace';
import type { CalendarOperations } from '../../../src/services/calendarNamespace/type';

function fixture(
  zone: string | null = 'Australia/Sydney',
  presentation: Pick<CalendarApprovalOptions, 'translate' | 'personLocale'> = {},
) {
  let timeZone = zone ?? undefined;
  const events = [
    {
      id: 'e1',
      title: 'Weekly planning brief',
      revision: 3,
      schedule: { kind: 'interval', seconds: 60 },
      prompt: 'old',
      target: { kind: 'existingSession', sessionId: 's1' },
      owner: { level: 'session', workspaceId: 'w1', sessionId: 's1' },
    },
  ];
  const operations = {
    create: vi.fn(async (draft) => draft),
    list: vi.fn(async () => events),
    update: vi.fn(async (_id, patch) => patch),
    loopStart: vi.fn(async () => undefined),
  };
  const approval = createCalendarApproval({
    ...presentation,
    sessionId: 's1',
    workspaceId: 'w1',
    personTimeZone: () => timeZone,
    reach: async (id: string) => {
      const event = events.find((entry) => entry.id === id);
      return event && { event: event as never, cross: false };
    },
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
  const requests: PoApprovalRequest[] = [];
  const service = {
    submit: async (request: PoApprovalRequest) => (requests.push(request), { id: `a${requests.length}` }),
    registerExecutor: () => () => undefined,
  } as PoApprovalService;
  // Description tests force the prompt (no applies) to read what the person sees; gateOwn runs the real Q2 check.
  const admit = (force: boolean, name: 'create' | 'update' | 'loopStart', args: unknown[]) => {
    const { applies, ...asking } = approval[name];
    return gateApproval({
      policy: force ? asking : { ...asking, ...(applies ? { applies } : {}) },
      operation: { kind: 'codemode', name: `calendar.${name}` },
      input: args[0],
      arguments: args,
      argumentFormat: 'positional',
      sessionId: 's1',
      toolCallId: 't',
      service,
    });
  };
  const gate = (name: 'create' | 'update' | 'loopStart', ...args: unknown[]) => admit(true, name, args);
  const gateOwn = (name: 'create' | 'update' | 'loopStart', ...args: unknown[]) => admit(false, name, args);
  /** The Q2 check as a subagent or background caller sees it. */
  const delegatedApplies = (name: 'create' | 'update' | 'loopStart', ...args: unknown[]) =>
    approval[name].applies!(args[0], { arguments: args, delegated: true } as never);
  return {
    api,
    operations,
    requests,
    gate,
    gateOwn,
    delegatedApplies,
    approval,
    setZone: (z: string) => (timeZone = z),
    events,
  };
}

const draft = {
  title: 'Weekly planning brief',
  schedule: { kind: 'cron', expr: '0 9 * * 1' },
  target: { kind: 'newSession', cwd: '/repo' },
  prompt: '  Summarise\nthe week.  ',
};

it('describes a create with the effective zone and target, the exact prompt, and no raw arguments', async () => {
  const f = fixture();
  await f.gate('create', draft);
  const [request] = f.requests;
  expect(request!.description.details![0]).toEqual({
    label: 'Schedule',
    value: 'Every Monday at 9:00 am (Australia/Sydney)',
  });
  expect(request!.description.details).toContainEqual({
    label: 'Runs in',
    value: 'A new session in /repo (workspace w1)',
  });
  expect(request!.description.content).toBe('  Summarise\nthe week.  ');
  expect(JSON.stringify(request!.description)).not.toContain('calendarReview');
  expect(request!.input).toMatchObject([
    { schedule: { tz: 'Australia/Sydney' }, target: { workspaceId: 'w1' } },
    { calendarReview: {} },
  ]);
});

it('replays exactly the reviewed zone even if the person zone changed, and refuses without a review', async () => {
  const f = fixture();
  await f.gate('create', draft);
  f.setZone('America/New_York');
  await f.api.create!(...(f.requests[0]!.input as unknown[]));
  expect(f.operations.create).toHaveBeenCalledWith(
    expect.objectContaining({ schedule: { kind: 'cron', expr: '0 9 * * 1', tz: 'Australia/Sydney' } }),
  );
  // A plain own create now runs unasked (Q2); one that widens power still needs its review.
  await expect(f.api.create!({ ...draft, assignment: { profile: 'p' } })).rejects.toThrow('review details are missing');
  await expect(f.api.loopStart!({ launcherId: 'po.default', input: {} })).rejects.toThrow('review details');
  await expect(f.api.update!('e1', { assignment: { profile: 'p' } })).rejects.toThrow('review details');
  expect(f.operations.create).toHaveBeenCalledTimes(1);
});

it('refuses a forged review in a fresh call and unknown fields, and unknown zones', async () => {
  const f = fixture();
  expect(await f.gate('create', draft, { calendarReview: {} })).toMatchObject({
    ok: false,
    reason: expect.stringContaining('reserved'),
  });
  expect(await f.gate('create', { ...draft, secret: 'x' })).toMatchObject({
    ok: false,
    reason: expect.stringContaining('cannot be reviewed'),
  });
  expect(await fixture(null).gate('create', draft)).toMatchObject({
    ok: false,
    reason: expect.stringContaining('timezone'),
  });
  expect(f.requests).toHaveLength(0);
});

it('shows workflow identity but refuses inputs it cannot show in full', async () => {
  const f = fixture();
  const base = { title: 't', schedule: { kind: 'interval', seconds: 60 }, target: { kind: 'newSession', cwd: '/r' } };
  expect(await f.gate('create', { ...base, workflow: { key: 'ship' } })).toMatchObject({ pending: true });
  expect(await f.gate('create', { ...base, workflow: { key: 'ship', inputs: { token: 'sk-secret' } } })).toMatchObject({
    ok: false,
    reason: expect.stringContaining('inputs cannot be shown'),
  });
  expect(JSON.stringify(f.requests)).not.toContain('sk-secret');
});

it('describes an update as a change, and refuses replay when the event revision moved', async () => {
  const f = fixture();
  await f.gate('update', 'e1', { prompt: 'new prompt' });
  const { description, input } = f.requests[0]!;
  expect(description.details![0]!.label).toBe('Change');
  expect(description.content).toBe('new prompt');
  await f.api.update!(...(input as unknown[]));
  // The revision travels to the write, which checks it atomically.
  expect(f.operations.update).toHaveBeenCalledWith('e1', { prompt: 'new prompt' }, 3, { revision: 3 });
  expect(await f.gate('update', 'missing', {})).toMatchObject({ ok: false });
});

it('fits titles and combined before/after values without clipping, and validates like Calendar', async () => {
  const f = fixture();
  const long = 'x'.repeat(121);
  expect(await f.gate('create', { ...draft, title: long })).toMatchObject({
    ok: false,
    reason: expect.stringContaining('too long'),
  });
  f.events[0]!.title = 'z'.repeat(130);
  expect(await f.gate('update', 'e1', { prompt: 'p' })).toMatchObject({
    ok: false,
    reason: expect.stringContaining('too long'),
  });
  f.events[0]!.title = 'w'.repeat(200);
  expect(await f.gate('update', 'e1', { title: 'y'.repeat(200) })).toMatchObject({
    ok: false,
    reason: expect.stringContaining('too long'),
  });
  expect(await f.gate('create', { ...draft, schedule: { kind: 'interval', seconds: 1 } })).toMatchObject({ ok: false });
  expect(await f.gate('create', { ...draft, prompt: undefined })).toMatchObject({ ok: false });
  expect(f.requests).toHaveLength(0);
});

it('names the workspace and host of a target', async () => {
  const f = fixture();
  await f.gate('create', { ...draft, target: { kind: 'existingSession', sessionId: 's1', hostId: 'h2' } });
  expect(f.requests[0]!.description.details).toContainEqual({ label: 'Runs in', value: 'Session s1 on host h2' });
  await f.gate('create', draft);
  expect(f.requests[1]!.description.details).toContainEqual({
    label: 'Runs in',
    value: 'A new session in /repo (workspace w1)',
  });
});

it('describes a schedule update first as Schedule, and built-in loops with the resolved zone', async () => {
  const f = fixture();
  await f.gate('update', 'e1', { schedule: { kind: 'cron', expr: '0 8 * * *' } });
  expect(f.requests[0]!.description.details![0]).toMatchObject({
    label: 'Schedule',
    value: expect.stringContaining('(Australia/Sydney)'),
  });
  await f.gate('loopStart', { launcherId: 'po.cron', input: { prompt: ' Check ', cron: '*/5 * * * *' } });
  expect(f.requests[1]!.description.details![0]).toEqual({
    label: 'Schedule',
    value: 'Cron */5 * * * * (Australia/Sydney)',
  });
  expect(f.requests[1]!.description.content).toBe('Check');
  expect(await f.gate('loopStart', { launcherId: 'custom', input: { a: 1 } })).toMatchObject({ ok: false });
});

it.each(['cancel', 'pause', 'resume', 'runNow'] as const)(
  'describes %s with the create target projection and keeps its source and title',
  async (name) => {
    const f = fixture();
    const policy = f.approval[name];
    for (const [target, value] of [
      [{ kind: 'existingSession', sessionId: 's1' }, 'This session'],
      [{ kind: 'existingSession', sessionId: 's2', hostId: 'h2' }, 'Session s2 on host h2'],
      [
        { kind: 'newSession', cwd: '/repo', workspaceId: 'w2', hostId: 'h2' },
        'A new session in /repo (workspace w2) on host h2',
      ],
    ] as const) {
      Object.assign(f.events[0]!, { target, prompt: '  Exact\nprompt.  ' });
      const description = await policy.describe('e1', { arguments: await policy.resolve!(['e1']) });
      expect(description.source).toBe('Calendar');
      expect(description.title).toBe(
        `${{ cancel: 'Cancel', pause: 'Pause', resume: 'Resume', runNow: 'Run now' }[name]}: Weekly planning brief`,
      );
      expect(description.details).toContainEqual({ label: 'Runs in', value });
      expect(description.summary).toContain('left to finish');
      if (name === 'resume' || name === 'runNow') {
        expect(description.details).toContainEqual({ label: 'Starts', value: 'Prompt' });
        expect(description.content).toBe('  Exact\nprompt.  ');
      } else {
        expect(description.content).toBeUndefined();
        expect(description.details?.some((row) => row.label === 'Starts')).toBe(false);
      }
      if (name === 'runNow') expect(description.summary).toContain('this new run is skipped');
    }
  },
);

it('uses the same target projection for tool cancel and names another owner explicitly', async () => {
  const f = fixture();
  const policy = f.approval.tool.cancel;
  const description = await policy.describe({ id: 'e1' }, { arguments: await policy.resolve!([{ id: 'e1' }]) });
  expect(description.details).toContainEqual({ label: 'Runs in', value: 'This session' });
  const cross = await f.approval.pause.describe('e1', {
    arguments: ['e1', { calendarReview: { revision: 3, owner: { level: 'workspace', workspaceId: 'w2' } } }],
  });
  expect(cross.details).toContainEqual({ label: 'Owner', value: 'Workspace w2' });
  expect(cross.details).toContainEqual({ label: 'Runs in', value: 'Session s1' });
});

it.each(['resume', 'runNow'] as const)(
  'projects workflow and action starts for %s without dumping inputs',
  async (name) => {
    const f = fixture();
    const event = f.events[0]!;
    const policy = f.approval[name];
    const describe = async () => policy.describe('e1', { arguments: await policy.resolve!(['e1']) });
    Object.assign(event, { prompt: undefined, workflow: { key: 'ship', prompt: '  Ship\nexactly.  ' } });
    const workflow = await describe();
    expect(workflow.details).toContainEqual({
      label: 'Starts',
      value: 'Workflow: ship (runs its steps as configured)',
    });
    expect(workflow.content).toBe('  Ship\nexactly.  ');
    Object.assign(event, { workflow: { key: 'ship', inputs: { secret: 'private' } } });
    await expect(describe()).rejects.toThrow('inputs cannot be shown');
    Object.assign(event, { workflow: undefined, action: { launcherId: 'custom' } });
    const action = await describe();
    expect(action.details).toContainEqual({ label: 'Starts', value: 'Action: custom (its effects are not previewed)' });
    expect(action.content).toBeUndefined();
    Object.assign(event, { action: { launcherId: 'custom', input: { secret: 'private' } } });
    await expect(describe()).rejects.toThrow('inputs cannot be shown');
  },
);

it('describes cancellation as a stop request for an action or workflow launch, not for a prompt', async () => {
  const f = fixture();
  Object.assign(f.events[0]!, { prompt: undefined, action: { launcherId: 'custom' } });
  const policy = f.approval.cancel;
  const description = await policy.describe('e1', { arguments: await policy.resolve!(['e1']) });
  expect(description.summary).toContain('An in-progress action or workflow launch receives a stop request.');
});

it.each(['resume', 'runNow'] as const)('refuses oversized %s prompt content instead of clipping it', async (name) => {
  const f = fixture();
  const policy = f.approval[name];
  const describe = async () => policy.describe('e1', { arguments: await policy.resolve!(['e1']) });
  // Each emoji is two UTF-16 code units.
  f.events[0]!.prompt = '😀'.repeat(32_768);
  expect((await describe()).content).toBe(f.events[0]!.prompt);
  f.events[0]!.prompt += 'x';
  await expect(describe()).rejects.toThrow('the prompt is too long to show in full');
});

it('reads the live person locale for descriptions without translating replay data or prompt content', async () => {
  let chinese = true;
  const f = fixture('UTC', {
    personLocale: () => (chinese ? 'zh-CN' : 'en'),
    translate: (key, fallback, vars) =>
      formatMessage(
        chinese
          ? ((
              {
                'calendar.ui.calendar': '日历',
                'calendar.approval.schedule': '计划',
                'calendar.approval.runsIn': '运行位置',
                'calendar.approval.thisSession': '当前会话',
                'calendar.approval.interval': '每 {seconds} 秒',
                'calendar.schedule.weekday.monday': '星期一',
                'calendar.schedule.weekly': '每{weekday} {time}（{tz}）',
              } as Record<string, string>
            )[key] ?? fallback)
          : fallback,
        vars,
      ),
  });
  await f.gate('create', {
    ...draft,
    schedule: { kind: 'interval', seconds: 45 },
    target: { kind: 'existingSession' },
  });
  const request = f.requests[0]!;
  expect(request.description.source).toBe('日历');
  expect(request.description.details).toContainEqual({ label: '计划', value: '每 45 秒' });
  expect(request.description.details).toContainEqual({ label: '运行位置', value: '当前会话' });
  expect(request.description.content).toBe(draft.prompt);
  expect(request.description.title).toBe(draft.title);
  expect(request.input).toMatchObject([
    { schedule: { kind: 'interval', seconds: 45 }, target: { sessionId: 's1' } },
    { calendarReview: {} },
  ]);
  const once = {
    ...draft,
    schedule: { kind: 'once', at: 1_800_000_000_000, tz: 'UTC' },
    target: { kind: 'existingSession' },
  };
  await f.gate('create', once);
  expect(f.requests[1]!.description.details![0]!.value).toBe(
    `${new Intl.DateTimeFormat('zh-CN', { timeZone: 'UTC', dateStyle: 'medium', timeStyle: 'short' }).format(once.schedule.at)} (UTC)`,
  );
  await f.gate('create', draft);
  expect(f.requests[2]!.description.details![0]!.value).toBe('每星期一 9:00（UTC）');
  chinese = false;
  await f.gate('create', { ...draft, schedule: { kind: 'interval', seconds: 60 } });
  expect(f.requests[3]!.description.source).toBe('Calendar');
  expect(f.requests[3]!.description.details![0]).toEqual({ label: 'Schedule', value: 'Every minute' });
});

it("Q2: runs Po's own non-destructive changes unasked and keeps every widening or delegated change asking", async () => {
  const f = fixture();
  // Own, direct, inside this session and workspace: no request.
  await f.gateOwn('create', draft);
  await f.gateOwn('create', { ...draft, target: { kind: 'existingSession' } });
  await f.gateOwn('update', 'e1', { title: 'Renamed' });
  await f.gateOwn('loopStart', { prompt: 'Check', intervalSeconds: 300 });
  expect(f.requests).toHaveLength(0);
  // Each of these still asks.
  // A subagent or background caller cannot skip the person: the check says ask (the gate then refuses it).
  expect(await f.delegatedApplies('create', draft)).toBe(true);
  expect(await f.delegatedApplies('update', 'e1', { title: 'Renamed' })).toBe(true);
  expect(await f.delegatedApplies('loopStart', { prompt: 'Check', intervalSeconds: 300 })).toBe(true);
  await f.gateOwn('create', { ...draft, assignment: { profile: 'admin' } });
  await f.gateOwn('create', { ...draft, target: { kind: 'existingSession', sessionId: 'other' } });
  await f.gateOwn('create', { ...draft, target: { kind: 'newSession', cwd: '/repo', workspaceId: 'w2' } });
  await f.gateOwn('create', { ...draft, target: { kind: 'existingSession', sessionId: 's1', hostId: 'h2' } });
  await f.gateOwn('update', 'e1', { target: { kind: 'existingSession', sessionId: 'other' } });
  expect(f.requests).toHaveLength(5);
  // An event it cannot reach is refused before any request is made.
  expect((await f.gateOwn('update', 'missing', { title: 'x' })).ok).toBe(false);
  expect(f.requests).toHaveLength(5);
});

it("Q2: an update to another owner's event still asks", async () => {
  const approval = createCalendarApproval({
    sessionId: 's1',
    workspaceId: 'w1',
    personTimeZone: () => 'UTC',
    reach: async () => ({ event: { id: 'x', revision: 1, title: 'Theirs' } as never, cross: true }),
  });
  const applies = approval.update.applies!;
  expect(await applies('x', { arguments: ['x', { title: 'Mine now' }] } as never)).toBe(true);
});

it('names sessions and workspaces in prompts, and falls back to ids when names are unknown', async () => {
  const approval = createCalendarApproval({
    sessionId: 's1',
    workspaceId: 'w1',
    personTimeZone: () => 'UTC',
    reach: async () => undefined,
    names: async () => ({ sessions: { s2: 'Release review' }, workspaces: { w1: 'po-studio' } }),
  });
  const describe = async (draft: unknown) => {
    const [args] = [await approval.create.resolve!([draft])];
    return approval.create.describe!(args[0], { arguments: args } as never);
  };
  const created = await describe({ ...draft, target: { kind: 'newSession', cwd: '/repo' } });
  expect(created.details).toContainEqual({ label: 'Runs in', value: 'A new session in /repo (workspace po-studio)' });
  const other = await describe({ ...draft, target: { kind: 'existingSession', sessionId: 's2' } });
  expect(other.details).toContainEqual({ label: 'Runs in', value: 'Session Release review' });
  const unknown = await describe({ ...draft, target: { kind: 'existingSession', sessionId: 's9' } });
  expect(unknown.details).toContainEqual({ label: 'Runs in', value: 'Session s9' });
});
