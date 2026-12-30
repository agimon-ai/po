import dgram from 'node:dgram';
import { Socket } from 'node:net';

import { PO_APPROVAL_CONTRACT, type PoApprovalRequest } from '@agimon-ai/po-core/approval';
import {
  LIVE_COMPUTER_USE_CONTRACT,
  type LiveComputerUseService,
  type LiveScreen,
} from '@agimon-ai/po-core/liveDesktop';
import { beforeEach, it, afterEach, expect, vi } from 'vitest';

import { GlobalLiveCompanion } from '../src/services/globalLiveCompanion';
import { createLiveSessionRouter } from '../src/services/liveSessionRouter';
import { LiveVoiceController } from '../src/services/liveVoiceController';
import { RealtimeDelivery } from '../src/services/realtimeDelivery';
import { createScreenPlanner } from '../src/services/realtimeRuntime/planner';
import type { ScreenAction } from '../src/types/realtime';

// Fail even if a provider or handback path catches the transport error.
const denied = vi.fn((): never => {
  throw new Error('Offline test attempted network access');
});
beforeEach(() => {
  denied.mockClear();
  vi.stubGlobal('fetch', denied);
  vi.stubGlobal('WebSocket', denied);
  vi.spyOn(Socket.prototype, 'connect').mockImplementation(denied);
  vi.spyOn(dgram, 'createSocket').mockImplementation(denied);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  expect(denied).not.toHaveBeenCalled();
});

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
} as const;
const lease = { grantId: 'g', epoch: 1 };
function bench(words = 'Open Notifications', label = 'Notifications', actions: ScreenAction[] = [{ kind: 'press' }]) {
  const revoke = new AbortController();
  const grant = {
    ...context,
    signal: revoke.signal,
    capabilities: { vision: true, control: true, hybridInput: false },
  };
  const node: LiveScreen['controls'][number] = {
    ref: 'row',
    fingerprint: 'a'.repeat(64),
    label,
    role: actions.some((a) => a.kind === 'type' || a.kind === 'focus') ? 'AXTextField' : 'AXRow',
    actions: ['AXPress'],
    enabled: true,
    focused: false,
    state: 0,
    expanded: actions[0]?.kind === 'collapse' ? 1 : 0,
    bounds: { x: 10, y: 20, width: 100, height: 25 },
  };
  const transport = vi.fn<typeof fetch>(
    async () =>
      new Response(
        'data: ' +
          JSON.stringify({
            type: 'response.output_text.delta',
            delta: JSON.stringify(actions.map((action) => ({ kind: 'act', action, ref: node.ref }))),
          }) +
          '\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
      ),
  );
  const planner = createScreenPlanner(
    { credentials: async () => ({ accountId: 'account', accessToken: 'fixture' }), refresh: vi.fn() },
    transport,
    context.model,
    async () => true,
  );
  let request: PoApprovalRequest;
  const approval = {
    submit: vi.fn(async (input: PoApprovalRequest) => {
      request = input;
      return { id: 'owner' };
    }),
    decisionStatus: vi.fn(async () => ({
      ...(request.input as object),
      operation: request.operation,
      state: 'succeeded',
      requirement: 'human',
      decidedAt: Date.now(),
      decidedBy: 'host:owner',
      decidedChannel: 'web',
    })),
    grantDecisionStatus: async () => 'minted',
    commitHookGrants: vi.fn(async () => true),
    markLiveSettlementDelivered: async () => true,
    expireHookGrantsByApprovalIds: vi.fn(),
    withdraw: vi.fn(),
    listDecisions: async () => [],
  };
  const apply = vi.fn((action: ScreenAction) => {
    switch (action.kind) {
      case 'press':
        node.state = 1;
        break;
      case 'type':
        node.value = action.text;
        break;
      case 'focus':
        node.focused = true;
        break;
      case 'expand':
        node.expanded = 1;
        break;
      case 'collapse':
        node.expanded = 0;
        break;
      case 'scroll':
      case 'scroll_to':
        node.bounds!.y += 10;
        break;
    }
  });
  const page = { controls: [node], revision: 'one', observedAt: 1, truncated: false };
  let phase = 'active';
  const desktop = {
    context: () => (phase === 'active' ? grant : undefined),
    status: async () => ({ ...lease, phase }),
    stop: vi.fn(async () => {
      phase = 'inactive';
      revoke.abort();
    }),
    annotate: vi.fn<LiveComputerUseService['annotate']>(),
    readScreen: vi.fn<LiveComputerUseService['readScreen']>(async () => structuredClone(page)),
    proposeAct: vi.fn<LiveComputerUseService['proposeAct']>(async (l, action, signal) => {
      phase = 'paused_approval';
      const outcome = await router.service.settle!(
        { ...l, targetRole: node.role, targetLabel: label },
        action,
        signal,
        async () => apply(action as ScreenAction),
      );
      if (!revoke.signal.aborted) phase = 'active';
      return outcome === 'executed' ? { outcome } : { outcome: 'blocked', settlement: outcome, reason: outcome };
    }),
  };
  const router: ReturnType<typeof createLiveSessionRouter> = createLiveSessionRouter(
    {
      resolve: (token: unknown) =>
        token === PO_APPROVAL_CONTRACT ? approval : token === LIVE_COMPUTER_USE_CONTRACT ? desktop : undefined,
    } as never,
    { context: { sessionId: 'work', interaction: 'interactive' } } as never,
    new AbortController().signal,
  );
  router.setLiveContext(context);
  const current = vi.fn(() => true);
  const delivery = new RealtimeDelivery({
    activationId: context.activationId,
    isOwned: () => true,
    isBusy: () => false,
    isBlocked: () => false,
    send: vi.fn(),
    sendRequest: async (requestId, _text, _intent, said) => {
      result = router.planLive(
        {
          ...context,
          ...lease,
          requestId,
          transcript: said.join(' '),
          current,
          planScreen: (input) => planner({ ...input, current }),
        },
        new AbortController().signal,
      );
      return 'submitted';
    },
  });
  let result: Promise<string | undefined> | undefined;
  const submit = (requestId: string, turnId: string) => {
    const request = { requestId, turnId, text: 'provider paraphrase' };
    delivery.observe({ type: 'request', ...request });
    return delivery.submitDetailed(request, true);
  };
  const run = async () => {
    delivery.observe({ type: 'transcript', text: words, role: 'user', complete: true, turnId: 'original' });
    expect(await submit('speech', 'other')).toMatchObject({ outcome: 'submitted' });
    return result;
  };
  return { run, submit, current, desktop, approval, router, revoke, transport, node, page, apply };
}

const cases: [string, string, ScreenAction[], number][] = [
  ['Open the notification settings', 'Notifications', [{ kind: 'press' }], 1],
  ['Select my work calendar', 'Work', [{ kind: 'press' }], 1],
  ['Put the cursor in Search', 'Search', [{ kind: 'focus' }], 0],
  ['Type green tea into the shopping list', 'Shopping list', [{ kind: 'type', text: 'green tea' }], 1],
  ['Expand the Downloads folder', 'Downloads', [{ kind: 'expand' }], 0],
  ['Collapse the Favorites section', 'Favorites', [{ kind: 'collapse' }], 0],
  ['Scroll down a page in the article', 'Article', [{ kind: 'scroll', direction: 'down', amount: 'page' }], 0],
  ['Scroll up one line in the recipe', 'Recipe', [{ kind: 'scroll', direction: 'up', amount: 'line' }], 0],
  ['Scroll to the delivery options', 'Delivery options', [{ kind: 'scroll_to' }], 0],
  [
    'Focus the title and type Friday meeting',
    'Title',
    [{ kind: 'focus' }, { kind: 'type', text: 'Friday meeting' }],
    1,
  ],
];
it.each(cases)('%s', async (words, label, actions, approvals) => {
  const f = bench(words, label, actions);
  expect(await f.run()).toBe('Done.');
  expect(f.transport).toHaveBeenCalledOnce();
  const payload = f.transport.mock.calls[0]![1]?.body;
  if (typeof payload !== 'string') throw new Error('Expected planner body');
  const body = JSON.parse(payload);
  expect(JSON.parse(body.input[0].content[0].text)).toMatchObject({ words, controls: [{ label, ref: 'row' }] });
  expect(f.apply.mock.calls.map(([action]) => action)).toEqual(
    actions.map((action) => ({ ...action, elementRef: 'row', fingerprint: f.node.fingerprint })),
  );
  expect(f.approval.commitHookGrants).toHaveBeenCalledTimes(approvals);
  expect(f.desktop.readScreen).toHaveBeenCalledTimes(1 + 2 * actions.length);
  for (const i of actions.keys()) {
    const order = [
      f.desktop.readScreen.mock.invocationCallOrder[1 + 2 * i],
      f.desktop.annotate.mock.invocationCallOrder[i],
      f.apply.mock.invocationCallOrder[i],
      f.desktop.readScreen.mock.invocationCallOrder[2 + 2 * i],
    ];
    expect(order).toEqual([...order].sort((a, b) => a! - b!));
  }
});
it('a page that never changes stops the remaining plan without claiming success', async () => {
  const f = bench('Open Details and expand it', 'Details', [{ kind: 'press' }, { kind: 'expand' }]);
  f.apply.mockImplementation(() => {});
  expect(await f.run()).toBe('I saw no visible change.');
  expect(f.transport).toHaveBeenCalledOnce();
  expect(f.apply).toHaveBeenCalledOnce();
  expect(f.desktop.readScreen).toHaveBeenCalledTimes(3);
});
it.each(['expiry', 'handoff', 'spoken stop'])(
  'withdraws the pending card on %s without spending it',
  async (reason) => {
    const f = bench();
    let waiting!: () => void;
    const pending = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    f.approval.grantDecisionStatus = async () => {
      waiting();
      return 'pending';
    };
    Object.assign(f.approval, {
      listDecisions: async () => [{ ...(await f.approval.decisionStatus()), approvalId: 'owner', state: 'pending' }],
    });
    if (reason === 'expiry') vi.useFakeTimers();
    const result = f.run();
    await pending;
    expect((await f.desktop.status()).phase).toBe('paused_approval');
    if (reason === 'expiry') await vi.advanceTimersByTimeAsync(60001);
    if (reason === 'handoff') f.router.setLiveContext({ ...context, sessionIncarnation: 'target', routeGeneration: 2 });
    if (reason === 'spoken stop') {
      // Drive the real local safety command when the paused broker no longer exposes grant context.
      const route = { scope: { sessionId: 'work' }, ...context, generation: context.routeGeneration };
      const holdFast = vi.fn();
      const companion = Object.create(GlobalLiveCompanion.prototype) as GlobalLiveCompanion;
      Object.assign(companion, {
        route,
        selectedRoute: route,
        desktop: { controller: new AbortController(), lease, context },
        agents: new Map([['work', { desktop: f.desktop, holdFast }]]),
      });
      const ui = { notify: vi.fn(), setStatus: vi.fn(), setIndicator: vi.fn() };
      const send = vi.fn();
      let polls = 0;
      const controller = new LiveVoiceController({
        host: {
          start: vi.fn(async () => undefined),
          stop: vi.fn(async () => undefined),
          send: vi.fn(async () => undefined),
          control: vi.fn(async () => undefined),
          poll: async (activationId) => ({
            activationId,
            state: 'active',
            cursor: 1,
            events: polls++
              ? []
              : [{ sequence: 1, event: { type: 'transcript', role: 'user', text: 'Stop.', complete: true } }],
          }),
        },
        clock: { now: Date.now, setInterval, setTimeout, clear: (handle) => clearTimeout(handle) },
        manualState: () => 'idle',
        contextText: () => '',
        isBusy: () => false,
        send,
        desktopControl: (command) => companion['desktopControl'](command),
        createId: () => context.activationId,
      });
      try {
        await controller.activate(ui);
        await vi.waitFor(() => expect(f.desktop.stop).toHaveBeenCalledOnce());
        expect(holdFast).toHaveBeenCalledExactlyOnceWith();
        expect(holdFast).toHaveBeenCalledBefore(f.desktop.stop);
        expect(send).not.toHaveBeenCalled();
      } finally {
        await controller.deactivate(ui);
      }
    }
    expect(await result).toBe('The action was cancelled.');
    expect(f.approval.withdraw).toHaveBeenCalledExactlyOnceWith('owner');
    expect(f.approval.commitHookGrants).not.toHaveBeenCalled();
    expect(f.apply).not.toHaveBeenCalled();
  },
);
it.each(['moved', 'renamed', 'secured', 'seal', 'lost proof'])('drops a late provider result: %s', async (reason) => {
  const f = bench();
  const respond = f.transport.getMockImplementation()!;
  f.transport.mockImplementationOnce(async (...args) => {
    const response = await respond(...args);
    if (reason === 'seal') f.revoke.abort();
    if (reason === 'lost proof') f.current.mockReturnValue(false);
    if (reason === 'secured') f.page.controls.length = 0;
    if (reason === 'moved') {
      f.node.bounds!.x++;
      f.node.fingerprint = 'b'.repeat(64);
    }
    if (reason === 'renamed') {
      f.node.label = 'Other';
      f.node.fingerprint = 'c'.repeat(64);
    }
    return response;
  });
  expect(await f.run()).toContain('could not confirm');
  expect(f.transport).toHaveBeenCalledOnce();
  expect(f.desktop.annotate).not.toHaveBeenCalled();
  expect(f.apply).not.toHaveBeenCalled();
});
it.each(['before', 'during', 'after', 'timeout'])(
  'no continuation or retry on input or app failure: %s',
  async (when) => {
    const f = bench('Select Downloads then expand it', 'Downloads', [{ kind: 'press' }, { kind: 'expand' }]);
    const act = f.desktop.proposeAct.getMockImplementation()!;
    if (when === 'before')
      f.approval.commitHookGrants.mockImplementationOnce(async () => {
        f.revoke.abort();
        return true;
      });
    if (when === 'during') f.apply.mockImplementationOnce(() => f.revoke.abort());
    if (when === 'after' || when === 'timeout')
      f.desktop.proposeAct.mockImplementationOnce(async (...args) => {
        const result = await act(...args);
        if (when === 'timeout') return { outcome: 'blocked', settlement: 'timeout', reason: 'no reply' };
        f.revoke.abort();
        return result;
      });
    expect(await f.run()).toBe(
      when === 'timeout'
        ? 'The app did not reply in time. I could not confirm the action.'
        : 'I could not confirm that.',
    );
    expect(f.desktop.proposeAct).toHaveBeenCalledOnce();
    expect(f.apply).toHaveBeenCalledTimes(when === 'before' ? 0 : 1);
  },
);
it('a second request cannot reuse speech already spent by fallback', async () => {
  const f = bench();
  expect(await f.run()).toBe('Done.');
  expect(await f.submit('second', 'original')).toMatchObject({ reason: 'awaiting_transcript' });
  expect(f.transport).toHaveBeenCalledOnce();
  expect(f.apply).toHaveBeenCalledOnce();
});
it('a different connection cannot use the desktop grant even with a matching lease and activation', async () => {
  const f = bench();
  f.router.setLiveContext({ ...context, connectionId: 'other' });
  expect(await f.run()).toContain('could not confirm');
  expect(f.desktop.readScreen).not.toHaveBeenCalled();
  expect(f.transport).not.toHaveBeenCalled();
});
