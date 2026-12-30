import {
  LIVE_COMPUTER_USE_CONTRACT,
  type LiveComputerUseService,
  type LiveScreen,
} from '@agimon-ai/po-core/liveDesktop';
import { Effect } from 'effect';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { GlobalLiveCompanion } from '../src/services/globalLiveCompanion';
import { createLiveSessionRouter } from '../src/services/liveSessionRouter';
import { liveImpact } from '../src/services/liveSessionRouter/guard';

const context = {
  activationId: 'a',
  routeGeneration: 1,
  sessionIncarnation: 'inc',
  mediaGeneration: 1,
  connectionId: 'desktop',
  mediaLeaseId: 'media',
  provider: 'codex-hybrid',
  model: 'gpt-6-luna',
  billingSource: 'chatgpt-oauth',
};
const lease = { grantId: 'g', epoch: 1 };
type Control = LiveScreen['controls'][number];
const control = (ref: string, extra: Partial<Control>): Control => ({
  ref,
  fingerprint: ref.padEnd(64, '0'),
  role: 'AXRow',
  focused: false,
  enabled: true,
  actions: [],
  bounds: { x: 10, y: 40, width: 100, height: 20 },
  ...extra,
});

beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
afterEach(() => void vi.useRealTimers());

function fixture() {
  const revoke = new AbortController();
  const capabilities = { vision: true, control: true, hybridInput: false };
  const grant = { ...context, signal: revoke.signal, capabilities };
  // A real scroll area has no name and stays put. Only its contents move.
  const area = control('area', {
    role: 'AXScrollArea',
    actions: ['scroll'],
    bounds: { x: 0, y: 0, width: 400, height: 600 },
  });
  const small = control('small', {
    role: 'AXScrollArea',
    actions: ['scroll'],
    bounds: { x: 500, y: 0, width: 50, height: 50 },
  });
  const row = control('row', { label: 'PRIVATE-ROW' });
  const clock = control('clock', { label: '10:00', bounds: { x: 900, y: 0, width: 40, height: 10 } });
  const page = { controls: [small, area, row, clock], revision: 'one', observedAt: 1, truncated: false };
  const apply = vi.fn((action: { direction: string }) => {
    row.bounds!.y += action.direction === 'down' ? -30 : 30;
  });
  const issued: LiveScreen[] = [];
  let phase = 'active';
  const desktop = {
    context: () => (phase === 'active' && !revoke.signal.aborted ? grant : undefined),
    status: async () => ({ ...lease, phase: revoke.signal.aborted ? 'inactive' : phase }),
    annotate: vi.fn<LiveComputerUseService['annotate']>(),
    readScreen: vi.fn<LiveComputerUseService['readScreen']>(async () => {
      const screen = structuredClone(page);
      issued.push(screen);
      return screen;
    }),
    proposeAct: vi.fn<LiveComputerUseService['proposeAct']>(async (bound, action, signal) => {
      const before = structuredClone(page);
      issued.push(before);
      phase = 'paused_approval';
      const outcome = await router.service.settle!(
        { ...bound, targetRole: 'AXScrollArea', targetLabel: '' },
        action,
        signal,
        async () => apply(action as { direction: string }),
      );
      phase = 'active';
      return outcome === 'executed'
        ? { outcome, before }
        : { outcome: 'blocked', settlement: outcome, reason: outcome };
    }),
  };
  const stages = vi.fn<(name: string, duration: number) => void>();
  const router: ReturnType<typeof createLiveSessionRouter> = createLiveSessionRouter(
    { resolve: (token: unknown) => (token === LIVE_COMPUTER_USE_CONTRACT ? desktop : undefined) } as never,
    { context: { sessionId: 'work', interaction: 'interactive' } } as never,
    new AbortController().signal,
    stages,
  );
  router.setLiveContext(context);
  const current = vi.fn(() => true);
  let id = 0;
  const scroll = (direction: 'up' | 'down' = 'down', signal = new AbortController().signal) =>
    router.scrollLive({ ...context, ...lease, requestId: String(++id), direction, current }, signal);
  const speak = () => router.prepareLive({ ...context, ...lease, current });
  return {
    router,
    desktop,
    grant,
    capabilities,
    page,
    area,
    row,
    clock,
    apply,
    issued,
    stages,
    current,
    revoke,
    scroll,
    speak,
  };
}

it.each(['down', 'up'] as const)('scrolls %s once in the largest unnamed area, without approval', async (direction) => {
  const f = fixture();
  expect(await f.scroll(direction)).toBe('Done.');
  expect(f.apply).toHaveBeenCalledExactlyOnceWith({
    kind: 'scroll',
    direction,
    amount: 'page',
    elementRef: 'area',
    fingerprint: f.area.fingerprint,
  });
  expect(f.desktop.readScreen.mock.calls.map(([, options]) => options)).toEqual([
    { includeScreenshot: false },
    { includeScreenshot: false },
  ]);
});

it('allows an unnamed target for scrolling only', () => {
  expect(liveImpact('scroll', {}, 'AXScrollArea', undefined)).toBe('safe');
  for (const kind of ['press', 'type', 'focus', 'expand', 'collapse', 'scroll_to'])
    expect(liveImpact(kind, {}, 'AXScrollArea', undefined)).toBe('blocked');
});

it('does not say done for a clock, or for contents it cannot match', async () => {
  const f = fixture();
  f.apply.mockImplementation(() => void (f.clock.label = '10:01'));
  expect(await f.scroll()).toBe('I saw no visible change.');
  f.apply.mockImplementation(() => void (f.row.label = 'Another row'));
  expect(await f.scroll()).toBe('I could not confirm that.');
});

it('stops after two tries without a visible change, and only for that step', async () => {
  const f = fixture();
  f.apply.mockImplementation(() => {});
  expect(await f.scroll()).toBe('I saw no visible change.');
  expect(await f.scroll()).toBe('I saw no visible change.');
  expect(await f.scroll()).toContain('tried that twice');
  expect(f.apply).toHaveBeenCalledTimes(2);
  f.apply.mockImplementation(() => void (f.row.bounds!.y += 30));
  expect(await f.scroll('up')).toBe('Done.');
  expect(await f.scroll()).toBe('Done.');
});

it('applies the same limit to planned steps', async () => {
  const f = fixture();
  f.area.label = 'Article';
  f.apply.mockImplementation(() => {});
  const plan = (requestId: string) =>
    f.router.planLive(
      {
        ...context,
        ...lease,
        requestId,
        transcript: 'Move the article down',
        current: f.current,
        planScreen: async () => [
          { kind: 'act', ref: 'area', action: { kind: 'scroll', direction: 'down', amount: 'line' } },
        ],
      },
      new AbortController().signal,
    );
  expect(await plan('p1')).toBe('I saw no visible change.');
  expect(await plan('p2')).toBe('I saw no visible change.');
  expect(await plan('p3')).toContain('tried that twice');
  expect(f.apply).toHaveBeenCalledTimes(2);
});

it('refuses to scroll in a look-only session, on lost proof, or with nothing to scroll', async () => {
  const f = fixture();
  f.capabilities.control = false;
  expect(await f.scroll()).toContain('only look and point');
  f.capabilities.control = true;
  f.current.mockReturnValue(false);
  expect(await f.scroll()).toContain('could not confirm');
  f.current.mockReturnValue(true);
  f.page.controls.splice(0, 2);
  expect(await f.scroll()).toContain('nothing to scroll');
  expect(f.desktop.proposeAct).not.toHaveBeenCalled();
});

it('reads once while the person speaks, uses it for the command and then erases it', async () => {
  const f = fixture();
  await Promise.all([f.speak(), f.speak()]);
  expect(f.desktop.readScreen).toHaveBeenCalledOnce();
  expect(f.desktop.readScreen.mock.calls[0]![1]).toEqual({ includeScreenshot: false });
  expect(f.desktop.annotate).not.toHaveBeenCalled();
  expect(f.desktop.proposeAct).not.toHaveBeenCalled();
  expect(await f.scroll()).toBe('Done.');
  expect(f.desktop.readScreen).toHaveBeenCalledTimes(2);
  expect(f.issued[0]).toMatchObject({ controls: [], revision: '' });
});

it.each(['age', 'route change'])('erases an unused early read on %s', async (reason) => {
  const f = fixture();
  await f.speak();
  expect(f.issued[0]!.controls).toHaveLength(4);
  if (reason === 'age') await vi.advanceTimersByTimeAsync(1000);
  else f.router.setLiveContext(undefined);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.issued[0]).toMatchObject({ controls: [], revision: '' });
});

it('waits for an early read instead of cancelling it, which would end the grant', async () => {
  const f = fixture();
  let finish!: () => void;
  const read = f.desktop.readScreen.getMockImplementation()!;
  f.desktop.readScreen.mockImplementationOnce(async (...args) => {
    await new Promise<void>((resolve) => (finish = resolve));
    return read(...args);
  });
  void f.speak();
  const request = new AbortController();
  const result = f.scroll('down', request.signal);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.desktop.readScreen).toHaveBeenCalledOnce();
  expect(f.desktop.readScreen.mock.calls[0]![2]).toBe(f.revoke.signal);
  request.abort();
  finish();
  expect(await result).toContain('could not confirm');
  expect(f.desktop.readScreen.mock.calls[0]![2].aborted).toBe(false);
  expect(f.apply).not.toHaveBeenCalled();
});

it('refuses a second command while one is running, so nothing moves later', async () => {
  const f = fixture();
  const [first, second] = await Promise.all([f.scroll(), f.scroll()]);
  expect(first).toBe('Done.');
  expect(second).toContain('still working');
  expect(f.apply).toHaveBeenCalledOnce();
});

it('reports stage names and durations only', async () => {
  const f = fixture();
  await f.speak();
  await f.scroll();
  expect(f.stages.mock.calls.map(([name]) => name)).toEqual(['early_read', 'act', 'check']);
  for (const call of f.stages.mock.calls) {
    expect(call).toHaveLength(2);
    expect(call[1]).toBeGreaterThanOrEqual(0);
  }
});

function companionFixture() {
  const f = fixture();
  const route = { ...context, generation: 1, scope: { sessionId: 'work' } };
  const signal = new AbortController().signal;
  const scrollLive = vi.fn(async (_input: { direction: string }, _signal: AbortSignal) => 'Done.');
  const planLive = vi.fn();
  const prepareLive = vi.fn(async () => {});
  const heard = vi.fn();
  const publish = vi.fn(async () => {});
  const admitToRoute = vi.fn();
  const refresh = vi.fn<() => Promise<AbortSignal | undefined>>(async () => signal);
  const binding = {
    context,
    controller: new AbortController(),
    lease,
    refresh,
    planScreen: vi.fn(),
    current: () => true,
    sameVoiceCall: () => true,
    seen: new Set(),
  };
  const companion = Object.create(GlobalLiveCompanion.prototype) as GlobalLiveCompanion;
  Object.assign(companion, {
    desktop: binding,
    route,
    selectedRoute: route,
    stopped: false,
    speaking: false,
    approvals: new Map(),
    agents: new Map([['work', { scrollLive, planLive, prepareLive, heard }]]),
    live: { publishFeedbackResult: publish, readbackActivationId: 'a' },
    options: { onNotice: vi.fn() },
  });
  const hear = (words: string) => companion['speechFinished'](words);
  return {
    ...f,
    companion,
    binding,
    refresh,
    scrollLive,
    planLive,
    prepareLive,
    heard,
    publish,
    admitToRoute,
    hear,
  };
}

it('passes only finished sentences to the selected session', () => {
  const f = companionFixture();
  f.companion['speechStarted']();
  expect(f.heard).not.toHaveBeenCalled();
  f.hear('Open the second tab.');
  expect(f.heard).toHaveBeenCalledExactlyOnceWith('Open the second tab.');
  Object.assign(f.companion, { selectedRoute: undefined });
  f.hear('Something else.');
  expect(f.heard).toHaveBeenCalledOnce();
});

it.each(['Scroll down.', ' scroll UP!', 'Do not scroll down.'])(
  'only reports finished words before admission: %s',
  async (words) => {
    const f = companionFixture();
    f.hear(words);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.heard).toHaveBeenCalledExactlyOnceWith(words);
    expect(f.refresh).not.toHaveBeenCalled();
    expect(f.scrollLive).not.toHaveBeenCalled();
    expect(f.planLive).not.toHaveBeenCalled();
    expect(f.publish).not.toHaveBeenCalled();
  },
);
it.each(['proof', 'transfer', 'stopping', 'route'])('takes no command after losing the %s', (reason) => {
  const f = companionFixture();
  if (reason === 'proof') f.binding.current = () => false;
  if (reason === 'transfer') Object.assign(f.companion, { transfer: {} });
  if (reason === 'stopping') Object.assign(f.binding, { stopping: true });
  if (reason === 'route') Object.assign(f.companion, { selectedRoute: undefined });
  f.hear('Scroll down.');
  f.companion['speechStarted']();
  expect(f.refresh).not.toHaveBeenCalled();
  expect(f.prepareLive).not.toHaveBeenCalled();
});

it('does not credit a scroll the person made by hand after the early read', async () => {
  const f = fixture();
  f.apply.mockImplementation(() => {});
  await f.speak();
  f.row.bounds!.y -= 200;
  expect(await f.scroll()).toBe('I saw no visible change.');
});

it('tries again after the person moves the contents by hand', async () => {
  const f = fixture();
  f.apply.mockImplementation(() => {});
  await f.scroll();
  await f.scroll();
  expect(await f.scroll()).toContain('tried that twice');
  f.row.bounds!.y += 100;
  expect(await f.scroll()).toBe('I saw no visible change.');
  expect(f.apply).toHaveBeenCalledTimes(3);
});

it('keeps the borrowed screen out of the public proposal result', async () => {
  const f = fixture();
  const action = {
    kind: 'scroll',
    direction: 'down',
    amount: 'page',
    elementRef: 'area',
    fingerprint: f.area.fingerprint,
  };
  const result = await f.router.proposeLive(
    { ...context, ...lease, requestId: 'direct', action: { kind: 'computer', action } },
    new AbortController().signal,
  );
  expect(result).toEqual({ outcome: 'executed' });
});

it('passes the whole request to the planner once, without consuming a scroll first', async () => {
  const f = companionFixture();
  f.planLive.mockResolvedValue('Opened.');
  let run!: () => Promise<string | undefined>;
  const signals: AbortSignal[] = [];
  Object.assign(f.companion, {
    admitToRoute: (...args: unknown[]) => {
      const planner = args[6] as { run: typeof run; signal: AbortSignal };
      run = planner.run;
      signals.push(planner.signal);
      return Effect.succeed('submitted');
    },
  });
  f.hear('Scroll down.');
  const said = ['Scroll down.', 'Open settings'];
  const steps = () => f.companion['admitSteps']('request', 'handoff', said);
  expect(await Effect.runPromise(Effect.gen(steps))).toBe('submitted');
  expect(f.scrollLive).not.toHaveBeenCalled();
  expect(f.planLive).not.toHaveBeenCalled();
  expect(await run()).toBe('Opened.');
  expect(f.planLive).toHaveBeenCalledOnce();
  expect(f.planLive.mock.calls[0]![0]).toMatchObject({ transcript: said.join('\n') });
  expect(signals[0]!.aborted).toBe(false);
});

it('starts one early read for each utterance', () => {
  const f = companionFixture();
  f.companion['speechStarted']();
  f.companion['speechStarted']();
  expect(f.prepareLive).toHaveBeenCalledOnce();
  f.hear('Open settings');
  f.companion['speechStarted']();
  expect(f.prepareLive).toHaveBeenCalledTimes(2);
});
