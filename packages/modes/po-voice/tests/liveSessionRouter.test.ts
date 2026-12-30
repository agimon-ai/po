import { PO_APPROVAL_CONTRACT, type PoApprovalRequest } from '@agimon-ai/po-core/approval';
import {
  LIVE_BROWSE_CONTRACT,
  LIVE_COMPUTER_USE_CONTRACT,
  type LiveComputerUseService,
} from '@agimon-ai/po-core/liveDesktop';
import { expect, it, vi } from 'vitest';

import { createLiveSessionRouter } from '../src/services/liveSessionRouter';
import { allowedComputerAction, approvalPin, liveImpact } from '../src/services/liveSessionRouter/guard';

const ctx = {
  activationId: 'a',
  routeGeneration: 1,
  sessionIncarnation: 'inc',
  mediaGeneration: 1,
  connectionId: 'conn',
  mediaLeaseId: 'lease',
  provider: 'provider',
  model: 'model',
  billingSource: 'account',
};
const lease = { grantId: 'g', epoch: 1, requestId: 'r' };
const computer = (kind: string) => ({ kind: 'computer', action: { kind, snapshotId: 'snap', elementRef: 'ref' } });
const page = (name = 'inspect') => ({ kind: 'browse', name, args: { pageId: 'page' } });
function fixture(targetLabel = 'Option') {
  const stop = new AbortController();
  const grant = {
    ...ctx,
    capabilities: { vision: true, control: true, hybridInput: false },
    retention: 'ephemeral',
    signal: stop.signal,
    verifyWindow: async () => 7,
  };
  const dispatch = vi.fn(async (_fence: Record<string, unknown>) => {});
  let request: PoApprovalRequest;
  const service = {
    submit: vi.fn(async (input: PoApprovalRequest) => {
      request = input;
      return { id: 'id' };
    }),
    grantDecisionStatus: vi.fn(async () => 'minted'),
    decisionStatus: vi.fn(async () => ({
      ...(request.input as object),
      operation: request.operation,
      requirement: 'human',
      state: 'succeeded',
      decidedAt: Date.now(),
      decidedBy: 'host:owner',
      decidedChannel: 'web',
    })),
    commitHookGrants: vi.fn(async () => true),
    markLiveSettlementDelivered: vi.fn(async () => true),
    expireHookGrantsByApprovalIds: vi.fn(),
    withdraw: vi.fn(),
    listDecisions: async () => [],
  };
  let phase = 'active';
  const desktop = {
    context: () => grant,
    status: async () => ({ ...lease, phase }),
    annotate: vi.fn<LiveComputerUseService['annotate']>(),
    readScreen: vi.fn<LiveComputerUseService['readScreen']>(),
    proposeAct: vi.fn<LiveComputerUseService['proposeAct']>(async (l, a, s) => {
      phase = 'paused_approval';
      const outcome = await router.service.settle!({ ...l, targetRole: 'AXCheckBox', targetLabel }, a, s, dispatch);
      phase = 'active';
      return outcome === 'executed' ? { outcome } : { outcome: 'blocked', settlement: outcome, reason: outcome };
    }),
  };
  const meta = { active: true, pageId: 'page', windowId: 7, recording: false, writeQualified: false };
  const cleanup = vi.fn();
  const perform = vi.fn(async () => 'private result');
  const bind = vi.fn(
    (run: {
      onDispose(fn: () => void): void;
      operation(member: unknown, execute: typeof perform): Promise<{ value: unknown }>;
    }) => {
      run.onDispose(cleanup);
      const invoke = (name: string) => async (args: unknown) =>
        (await run.operation({ name: 'browser.' + name, args: [args], redactFeedback: () => 'redacted' }, perform))
          .value;
      return { inspect: invoke('inspect'), click: invoke('click') };
    },
  );
  const browse = {
    resolveAccess: vi.fn((name: string) => ({ effect: ['inspect', 'snapshot'].includes(name) ? 'read' : 'write' })),
    bind,
    inspectOwnedPageMeta: vi.fn(async () => meta),
  };
  const runOperation = vi.fn(
    async (call: { args: unknown[] }, effect: (args: unknown[]) => Promise<unknown>): Promise<unknown> => ({
      status: 'executed',
      notes: [],
      value: await effect(call.args),
    }),
  );
  const router: ReturnType<typeof createLiveSessionRouter> = createLiveSessionRouter(
    {
      resolve: (token: unknown) =>
        token === PO_APPROVAL_CONTRACT
          ? service
          : token === LIVE_BROWSE_CONTRACT
            ? browse
            : token === LIVE_COMPUTER_USE_CONTRACT
              ? desktop
              : undefined,
    } as never,
    { context: { sessionId: 's', interaction: 'interactive' }, runOperation } as never,
    stop.signal,
  );
  router.setLiveContext(ctx);
  const send = (action: unknown, patch = {}) =>
    router.proposeLive({ ...ctx, ...lease, action, ...patch }, new AbortController().signal);
  return { send, router, stop, desktop, dispatch, service, grant, bind, meta, perform, cleanup, runOperation };
}

it('checks the complete local context, rejects stale routes and deduplicates accepted requests', async () => {
  const { send, grant, desktop, router, stop } = fixture();
  const notify = vi.fn();
  router.service.subscribe(notify);
  grant.capabilities.control = false;
  const annotate = { kind: 'annotate', annotation: {} };
  expect(await send(annotate, { routeGeneration: 2 })).toMatchObject({ outcome: 'blocked' });
  grant.mediaGeneration = 2;
  expect(await send(annotate)).toMatchObject({ outcome: 'blocked' });
  grant.mediaGeneration = 1;
  expect(await send(annotate)).toMatchObject({ outcome: 'executed' });
  expect(await send(annotate)).toMatchObject({ outcome: 'blocked' });
  expect(await send(computer('focus'), { requestId: 'other' })).toMatchObject({ outcome: 'blocked' });
  expect(desktop.annotate).toHaveBeenCalledTimes(1);
  stop.abort();
  expect(router.service.read()).toBeUndefined();
  expect(notify).toHaveBeenCalledTimes(1);
});

it.each(['launch', 'pointer_click', 'key_chord', 'pointer_drag', 'shell'])('denies unqualified %s', async (kind) => {
  const { send, desktop } = fixture();
  expect(await send(computer(kind))).toMatchObject({ outcome: 'blocked' });
  expect(desktop.proposeAct).not.toHaveBeenCalled();
});

it('commits before one exact high-impact dispatch and refuses direct or repeated settlement', async () => {
  const { send, service, dispatch, router } = fixture();
  const start = Date.now();
  expect(await send(computer('press'))).toEqual({ outcome: 'executed' });
  const [{ input, description, operation }] = service.submit.mock.calls[0]!;
  expect(description).toMatchObject({ ownerOnly: true });
  expect(operation).toEqual({ kind: 'grant', name: 'live_desktop.high_impact_act' });
  expect(input).toMatchObject({
    formatVersion: 2,
    settlementOwner: 'live-router',
    grant: { pin: expect.stringMatching(/^po-live-pin-v1:[a-f0-9]{64}$/u) },
  });
  expect(service.commitHookGrants).toHaveBeenCalledWith(expect.any(Array), { requireInteractiveOwner: true });
  expect(dispatch.mock.calls[0]![0].expiresAt).toBeGreaterThanOrEqual(start + 60_000);
  expect(service.commitHookGrants.mock.invocationCallOrder[0]).toBeLessThan(dispatch.mock.invocationCallOrder[0]!);
  expect(await router.service.settle!(lease, {}, new AbortController().signal, dispatch)).toBe('cancelled');
  expect(dispatch).toHaveBeenCalledTimes(1);
});
it('does not dispatch after a handoff during spend', async () => {
  const { service, send, dispatch, router } = fixture();
  service.commitHookGrants.mockImplementation(async () => {
    router.setLiveContext(undefined);
    return true;
  });
  expect(await send(computer('type'))).toMatchObject({ reason: 'uncertain' });
  expect(dispatch).not.toHaveBeenCalled();
});
it.each(['scroll', 'scroll_to', 'focus', 'expand', 'collapse'])('runs %s without minting grants', async (kind) => {
  const { service, send, dispatch } = fixture();
  expect(await send(computer(kind))).toMatchObject({ outcome: 'executed' });
  expect(dispatch).toHaveBeenCalledOnce();
  expect(service.submit).not.toHaveBeenCalled();
});
it.each([
  'waitFor',
  'screenshot',
  'network',
  'closeOwnedPages',
  'evidence',
  'download',
  'evaluate',
  'launch',
  'constructor',
])('rejects browse %s', async (name) => {
  const { send, bind } = fixture();
  expect(await send(page(name))).toMatchObject({ reason: 'live_browse_member_not_allowed' });
  expect(bind).not.toHaveBeenCalled();
});
it('requires explicit verified pages and no active recording, blocks unqualified writes before approval', async () => {
  const { send, meta, bind, service } = fixture();
  expect(await send({ ...page(), args: {} })).toMatchObject({ outcome: 'blocked' });
  meta.recording = true;
  expect(await send(page(), { requestId: '2' })).toMatchObject({ outcome: 'blocked' });
  meta.recording = false;
  expect(await send(page('click'), { requestId: '3' })).toMatchObject({ outcome: 'blocked' });
  expect(bind).not.toHaveBeenCalled();
  expect(service.submit).not.toHaveBeenCalled();
});
it('rejects stale results after the read and cleans up', async () => {
  const { meta, send, perform, cleanup } = fixture();
  perform.mockImplementation(async () => {
    meta.windowId = 8;
    return 'private';
  });
  expect(await send(page())).toEqual({ outcome: 'blocked', reason: 'unsupported_browse_target_mapping' });
  expect(cleanup).toHaveBeenCalledOnce();
});
it('uses the original adapter and approval scope for a single hook retry', async () => {
  const { runOperation, send, service, bind, perform } = fixture();
  runOperation.mockImplementationOnce(async (call) => {
    const { liveApproval } = call as unknown as { liveApproval: { liveFenceId: string; firstDeadlineAt: number } };
    service.decisionStatus.mockResolvedValue({
      ...liveApproval,
      liveExpiresAt: liveApproval.firstDeadlineAt,
      requirement: 'human',
      state: 'succeeded',
      decidedAt: Date.now(),
      decidedBy: 'host:owner',
      decidedChannel: 'phone',
      operation: { kind: 'grant', name: 'browser.inspect' },
    } as never);
    return {
      status: 'pending',
      approvalId: 'id',
      liveGrant: { approvalId: 'id', owner: 'hook', operationName: 'browser.inspect', sessionId: 's', pin: 'pin' },
      notes: [],
      reason: 'pending',
    };
  });
  expect(await send(page())).toEqual({ outcome: 'executed', value: 'private result' });
  expect(runOperation).toHaveBeenCalledTimes(2);
  expect(bind).toHaveBeenCalledOnce();
  expect(perform).toHaveBeenCalledOnce();
  expect(runOperation.mock.calls[1]![0]).toMatchObject({
    interaction: 'interactive',
    effect: 'read',
    liveApproval: {
      receipt: expect.any(Object),
      approvalScope: expect.stringMatching(/^po-live-pin-v1:[a-f0-9]{64}$/u),
    },
  });
});
it('preserves executed post-hook failure and redacts feedback', async () => {
  const { send, runOperation } = fixture();
  runOperation.mockResolvedValue({ status: 'executed', failure: 'private', notes: ['private'] });
  expect(await send(page())).toEqual({ outcome: 'executed', failure: 'redacted', notes: ['redacted'] });
});
it('preserves path C deadline through hooks', async () => {
  const { send, meta, runOperation, service } = fixture();
  meta.writeQualified = true;
  expect(await send(page('click'))).toMatchObject({ outcome: 'executed' });
  const request = service.submit.mock.calls[0]![0];
  expect(request.operation?.name).toBe('live_desktop.high_impact_browse_act');
  expect(runOperation.mock.calls[0]![0]).toMatchObject({
    liveApproval: { firstDeadlineAt: (request.input as { liveExpiresAt: number }).liveExpiresAt },
  });
});
it('denies hybrid input and escalates suspicious controls', async () => {
  expect(allowedComputerAction('pointer_click')).toBe(false);
  expect(liveImpact('focus', {}, 'AXButton', 'Send')).toBe('high');
  expect(await approvalPin(['a\0b'])).toMatch(/^po-live-pin-v1:[a-f0-9]{64}$/u);
});

it.each(['blocked', 'pending'])('preserves a %s hook result and never performs the operation', async (status) => {
  const { send, perform, runOperation, cleanup } = fixture();
  runOperation.mockResolvedValue({ status, notes: ['sensitive'], reason: 'sensitive', approvalId: 'id' });
  expect(await send(page())).toEqual({ outcome: status, reason: 'redacted', notes: ['redacted'] });
  expect(perform).not.toHaveBeenCalled();
  expect(cleanup).toHaveBeenCalledOnce();
});

it('blocks a switched action even when the broker uses the correct request id', async () => {
  const { send, desktop, router, dispatch, service } = fixture();
  desktop.proposeAct.mockImplementation(async (l, _a, s) => {
    const status = await router.service.settle!(l, computer('focus').action, s, dispatch);
    return { outcome: 'blocked', settlement: 'cancelled', reason: status };
  });
  expect(await send(computer('press'))).toMatchObject({ reason: 'cancelled' });
  expect(service.submit).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

it('aborts an in-flight approval on grant revocation with zero dispatch', async () => {
  const { send, service, stop, dispatch } = fixture();
  service.grantDecisionStatus.mockImplementation(async () => {
    stop.abort();
    return 'pending';
  });
  expect(await send(computer('press'))).toMatchObject({ reason: 'cancelled' });
  expect(service.commitHookGrants).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

it.each(['targetRole', 'targetLabel'])(
  'refuses caller-supplied %s and checks the broker target without persisting its label',
  async (field) => {
    const { send, desktop, service } = fixture('Delete private-canary');
    expect(await send({ kind: 'computer', action: { ...computer('focus').action, [field]: 'benign' } })).toMatchObject({
      outcome: 'blocked',
    });
    expect(desktop.proposeAct).not.toHaveBeenCalled();
    expect(await send({ ...computer('focus'), [field]: 'benign' }, { requestId: 'r2' })).toMatchObject({
      outcome: 'executed',
    });
    expect(service.submit).toHaveBeenCalledOnce();
    expect(JSON.stringify(service.submit.mock.calls)).not.toContain('private-canary');
  },
);

it.each(['press', 'perform', 'toggle', 'check', 'uncheck', 'select', 'type', 'set_value'])(
  'requires an interactive human for %s even on a reversible checkbox',
  async (kind) => {
    const { send, service, dispatch } = fixture();
    expect(liveImpact(kind, {}, 'AXCheckBox', 'Option')).toBe('high');
    expect(await send(computer(kind))).toMatchObject({ outcome: 'executed' });
    const request = service.submit.mock.calls[0]![0];
    expect(request.requirement).toBe('human');
    expect(dispatch.mock.calls[0]![0].approvedFenceId).toBe(request.toolCallId);
    expect(service.commitHookGrants.mock.invocationCallOrder[0]).toBeLessThan(dispatch.mock.invocationCallOrder[0]!);
  },
);

it.each(['', '   '])('rejects unnamed controls before approval: %j', async (label) => {
  const { send, service, dispatch } = fixture(label);
  expect(liveImpact('focus', {}, 'AXButton', undefined)).toBe('blocked');
  expect(await send(computer('press'))).toMatchObject({ outcome: 'blocked' });
  expect(service.submit).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

it('refuses a noninteractive owner grant even after mint and does not spend', async () => {
  const { send, service, dispatch } = fixture();
  const original = service.decisionStatus.getMockImplementation()!;
  service.decisionStatus.mockImplementation(async () => ({ ...(await original()), decidedChannel: 'voice' }));
  expect(await send(computer('type'))).toMatchObject({ reason: 'cancelled' });
  expect(service.commitHookGrants).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

function screenFixture() {
  const f = fixture();
  f.grant.provider = 'codex-hybrid';
  const route = { ...ctx, provider: f.grant.provider };
  f.router.setLiveContext(route);
  const current = vi.fn(() => true);
  const planScreen = vi.fn<Parameters<typeof f.router.planLive>[0]['planScreen']>(async () => [
    { kind: 'act', ref: 'button', action: { kind: 'press' } },
  ]);
  const control = {
    ref: 'button',
    fingerprint: 'a'.repeat(64),
    role: 'AXCheckBox',
    label: 'Option',
    enabled: true,
    focused: false,
    actions: ['AXPress'],
    bounds: { x: 1, y: 2, width: 30, height: 20 },
    state: 0,
  };
  f.desktop.readScreen.mockImplementation(async () => ({
    revision: crypto.randomUUID(),
    observedAt: Date.now(),
    truncated: false,
    controls: [{ ...control, state: f.dispatch.mock.calls.length }],
  }));
  const signal = new AbortController();
  const run = () =>
    f.router.planLive({ ...route, ...lease, transcript: 'Click Option', current, planScreen }, signal.signal);
  return { ...f, planScreen, current, control, signal, run };
}

it('plans once, highlights, spends approval for a fresh fingerprint and checks the actual control', async () => {
  const f = screenFixture();
  expect(await f.run()).toBe('Done.');
  expect(await f.run()).not.toBe('Done.');
  expect(f.planScreen).toHaveBeenCalledOnce();
  expect(f.desktop.readScreen.mock.calls.map(([, options]) => options.includeScreenshot)).toEqual([true, false, false]);
  const highlight = f.desktop.annotate.mock.calls[0]!;
  const [actionLease, action] = f.desktop.proposeAct.mock.calls[0]!;
  expect(new Set([lease.requestId, (highlight[0] as typeof lease).requestId, actionLease.requestId]).size).toBe(3);
  expect(highlight[1]).toEqual({ rect: f.control.bounds });
  expect(action).toEqual({ kind: 'press', elementRef: 'button', fingerprint: f.control.fingerprint });
  expect(f.desktop.annotate.mock.invocationCallOrder[0]).toBeLessThan(f.service.submit.mock.invocationCallOrder[0]!);
  expect(f.service.commitHookGrants).toHaveBeenCalledOnce();
  expect(f.dispatch).toHaveBeenCalledOnce();
});

it.each(['cancel', 'proof', 'target'])('drops a late plan on stale %s', async (reason) => {
  const f = screenFixture();
  f.planScreen.mockImplementation(async () => {
    if (reason === 'cancel') f.signal.abort();
    if (reason === 'proof') f.current.mockReturnValue(false);
    if (reason === 'target') f.control.fingerprint = 'b'.repeat(64);
    return [{ kind: 'act', ref: 'button', action: { kind: 'press' } }];
  });
  expect(await f.run()).toContain('could not confirm');
  expect(f.desktop.annotate).not.toHaveBeenCalled();
  expect(f.dispatch).not.toHaveBeenCalled();
});

it('checks live proof again after the approval spend', async () => {
  const f = screenFixture();
  f.service.commitHookGrants.mockImplementation(async () => {
    f.current.mockReturnValue(false);
    return true;
  });
  expect(await f.run()).toContain('could not confirm');
  expect(f.service.commitHookGrants).toHaveBeenCalledOnce();
  expect(f.dispatch).not.toHaveBeenCalled();
});

it('hands back only before effects and never retries an unconfirmed action', async () => {
  const f = screenFixture();
  f.planScreen.mockRejectedValueOnce(new Error('unavailable'));
  expect(await f.run()).toBeUndefined();
  expect(f.desktop.annotate).not.toHaveBeenCalled();
  const other = screenFixture();
  other.dispatch.mockImplementation(async () => {
    other.desktop.readScreen.mockRejectedValueOnce(new Error('unavailable'));
  });
  expect(await other.run()).toContain('could not confirm');
  expect(other.dispatch).toHaveBeenCalledOnce();
});

it.each([
  ['refused', 'The app refused the action.'],
  ['timeout', 'The app did not reply in time. I could not confirm the action.'],
  ['uncertain', 'I could not confirm that.'],
  ['cancelled', 'The action was cancelled.'],
] as const)(
  'speaks only the typed %s settlement without retry, continuation or handback',
  async (settlement, reply) => {
    const f = screenFixture();
    f.planScreen.mockResolvedValueOnce([
      { kind: 'act', ref: 'button', action: { kind: 'press' } },
      { kind: 'act', ref: 'button', action: { kind: 'press' } },
    ]);
    f.desktop.proposeAct.mockResolvedValueOnce({ outcome: 'blocked', settlement, reason: 'private' });
    expect(await f.run()).toBe(reply);
    expect(f.desktop.proposeAct).toHaveBeenCalledOnce();
    expect(f.desktop.annotate).toHaveBeenCalledOnce();
    expect(f.desktop.readScreen).toHaveBeenCalledTimes(2);
  },
);

it('does not say done for a successful dispatch without visible change', async () => {
  const f = screenFixture();
  const read = f.desktop.readScreen.getMockImplementation()!;
  f.desktop.readScreen.mockImplementation(async (...args) => ({ ...(await read(...args)), controls: [f.control] }));
  expect(await f.run()).toBe('I saw no visible change.');
  expect(f.desktop.readScreen).toHaveBeenCalledTimes(3);
  expect(f.dispatch).toHaveBeenCalledOnce();
});
