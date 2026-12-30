import {
  PO_APPROVAL_CONTRACT,
  type PoApprovalRequest,
  type PoApprovalDecisionStatus,
} from '@agimon-ai/po-core/approval';
import type { PoComputerUseSessionAccess } from '@agimon-ai/po-core/hubChannel';
import { LIVE_ACTIVATION_CONTEXT_CONTRACT, type LiveComputerUseService } from '@agimon-ai/po-core/liveDesktop';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { afterEach, expect, it, vi } from 'vitest';

import {
  createLiveDesktop,
  liveProviderName,
  type LiveActivationLease,
  type ResolvedLiveRequest,
} from '../../src/services/liveDesktop';

const display = {
  scope: 'display',
  displayId: 2,
  displayName: 'Monitor',
  bounds: { x: 1, y: 0, width: 800, height: 600 },
  backingScaleFactor: 2,
  topologyFingerprint: 'monitor-v1',
};
const proposal = {
  target: { scope: 'display', displayId: 2 },
  reason: 'Review',
  capabilities: { vision: true, control: false, hybridInput: false },
  retention: 'ephemeral',
  durationMinutes: 5,
} as const;
const signal = new AbortController().signal;
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  vi.restoreAllMocks();
});
async function fixture(scoped: Partial<LiveComputerUseService> = {}) {
  const scope = await PoServerScope.open('session');
  const context = {
    provider: 'provider',
    model: 'model',
    billingSource: 'personal',
    connectionId: 'owner',
    mediaLeaseId: 'lease',
    mediaGeneration: 1,
    routeGeneration: 1,
    activationId: 'call',
    sessionIncarnation: 'work',
  };
  let refresh = () => {};
  await scope.bind(LIVE_ACTIVATION_CONTEXT_CONTRACT, {
    read: () => context,
    subscribe(listener) {
      refresh = listener;
      return () => {};
    },
  });
  const targets = vi.fn(async () => [display]);
  const decision: PoApprovalDecisionStatus = {
    operation: { kind: 'tool', name: 'computer_live_request' },
    approvalId: 'a',
    state: 'running',
    requirement: 'human',
    decidedBy: 'host:owner',
    decidedChannel: 'phone',
  };
  const submit = vi.fn(async (request: PoApprovalRequest) => {
    Object.assign(decision, { conflictKey: request.conflictKey, correlationId: request.correlationId });
    return { id: 'a' };
  });
  const withdraw = vi.fn(async () => true);
  const decisionStatus = vi.fn(async () => decision);
  const listDecisions = vi.fn(async () => [decision]);
  let changed = () => {};
  const reviewLive = async ({ read }: { read(this: void, input: unknown): unknown }) =>
    read(submit.mock.calls[0]![0].input);
  const reviews = { reviewLive };
  await scope.bind(PO_APPROVAL_CONTRACT, {
    ...reviews,
    submit,
    withdraw,
    decisionStatus,
    listDecisions,
    onChanged(listener) {
      changed = listener;
      return () => {};
    },
    registerExecutor: () => () => {},
  });
  const activate = vi.fn(async (lease: LiveActivationLease) => {
    await lease.verify();
    await lease.verify();
  });
  const stop = vi.fn(async () => {});
  const live = createLiveDesktop({
    sessionId: 'work',
    scope,
    enabled: () => true,
    desktop: {
      targets,
      subscribeFrames: vi.fn(),
      subscribeControlEvents: vi.fn(),
      policy: {
        enabled: true,
        liveDesktop: { enabled: true, vision: true, control: false, hybridInput: false, cursorSpeed: 'slow' },
      },
    } as unknown as PoComputerUseSessionAccess,
    broker: { stop, ...scoped } as unknown as LiveComputerUseService,
    activate,
    warn: vi.fn(),
  });
  cleanup.push(() => live.dispose());
  return {
    live,
    targets,
    submit,
    decision,
    decisionStatus,
    changed,
    withdraw,
    activate,
    stop,
    context,
    refresh,
    async request() {
      await live.service.requestActivation(proposal, signal);
      targets.mockClear();
      return submit.mock.calls[0]![0].input;
    },
  };
}

it('names the provider in the approval in words a person knows', () => {
  expect(['codex-hybrid', 'openai-realtime', 'other'].map(liveProviderName)).toEqual(['ChatGPT', 'OpenAI', 'other']);
});

it('pins a host-derived display and billing context and rechecks the interactive decision at all four boundaries', async () => {
  const f = await fixture();
  const input = await f.request();
  expect(input).toEqual({ consentId: expect.any(String), digest: expect.stringMatching(/^[a-f0-9]{64}$/u) });
  expect(JSON.stringify(f.submit.mock.calls)).not.toContain('monitor-v1');
  expect(f.submit.mock.calls[0]![0]).toMatchObject({
    operation: f.decision.operation,
    description: { ownerOnly: true, summary: expect.stringContaining('sometimes one image, to provider') },
    conflictKey: 'computer-use-live-activation',
    requirement: 'human',
  });
  expect(f.activate).not.toHaveBeenCalled();
  await f.live.execute(input, 'a', signal);
  expect(f.targets).toHaveBeenCalledOnce();
  expect(f.decisionStatus).toHaveBeenCalledTimes(4);
  f.context.mediaGeneration++;
  f.refresh();
  expect(f.activate.mock.calls[0]![0].signal.aborted).toBe(true);
  expect(f.stop).toHaveBeenCalledOnce();
});
it.each([
  { decidedChannel: undefined },
  { decidedChannel: 'voice' },
  { decidedBy: 'guest' },
  { requirement: 'ask' },
  { state: 'pending' },
  { approvalId: 'other' },
  { operation: { kind: 'tool', name: 'computer_fast_recording_request' } },
])('rejects %o before touching inventory or claims', async (patch) => {
  const f = await fixture();
  const input = await f.request();
  Object.assign(f.decision, patch);
  await expect(f.live.execute(input, 'a', signal)).rejects.toThrow();
  expect(f.targets).not.toHaveBeenCalled();
  expect(f.activate).not.toHaveBeenCalled();
});
it('rejects a changed pin and an expired activation', async () => {
  const f = await fixture();
  const input = await f.request();
  f.targets.mockResolvedValueOnce([{ ...display, backingScaleFactor: 1 }]);
  await expect(f.live.execute(input, 'a', signal)).rejects.toThrow();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120000);
  await expect(f.live.execute(input, 'a', signal)).rejects.toThrow();
  expect(f.targets).toHaveBeenCalledOnce();
  expect(f.activate).not.toHaveBeenCalled();
});
it('withdraws even when the context ends while durable submission is in flight', async () => {
  const f = await fixture();
  f.submit.mockImplementationOnce(async () => {
    f.context.connectionId = 'new';
    f.refresh();
    return { id: 'a' };
  });
  await expect(f.request()).rejects.toThrow();
  expect(f.withdraw).toHaveBeenCalledWith('a');
});
it('rejects host field injection, desktop scope and duplicate identities', async () => {
  const f = await fixture();
  for (const patch of [{ model: 'other' }, { target: { scope: 'desktop' } }, { keepTrace: true }])
    await expect(f.live.policy.resolve!([{ ...proposal, ...patch }])).rejects.toThrow();
  expect(f.targets).not.toHaveBeenCalled();
  f.targets.mockResolvedValueOnce([display, display]);
  await expect(f.request()).rejects.toThrow();
  expect(f.submit).not.toHaveBeenCalled();
});

it('withdraws a direct-tool receipt persisted after its voice generation was replaced', async () => {
  const f = await fixture();
  const [input] = await f.live.policy.resolve!([proposal]);
  f.context.activationId = 'new';
  f.refresh();
  Object.assign(f.decision, { state: 'pending', correlationId: (input as ResolvedLiveRequest).consentId });
  f.changed();
  await vi.waitFor(() => expect(f.withdraw).toHaveBeenCalledWith('a'));
  expect(f.activate).not.toHaveBeenCalled();
});

it('refuses unqualified capabilities and control-only recordings before resolving a pin', async () => {
  const f = await fixture();
  for (const retention of ['ephemeral', 'record'])
    await expect(
      f.live.policy.resolve!([
        { ...proposal, retention, capabilities: { vision: false, control: true, hybridInput: false } },
      ]),
    ).rejects.toThrow();
  expect(f.targets).not.toHaveBeenCalled();
});

it('rechecks the owner and context after async inventory, then aborts if stopped during activation', async () => {
  const f = await fixture();
  const input = await f.request();
  f.targets.mockImplementationOnce(async () => {
    Object.assign(f.decision, { decidedBy: 'guest' });
    return [display];
  });
  await expect(f.live.execute(input, 'a', signal)).rejects.toThrow();
  expect(f.activate).not.toHaveBeenCalled();
  Object.assign(f.decision, { decidedBy: 'host:owner' });
  f.activate.mockImplementationOnce(async (lease) => {
    await f.live.service.stop();
    expect(lease.signal.aborted).toBe(true);
  });
  await expect(f.live.execute(input, 'a', signal)).rejects.toThrow();
  expect(f.stop).toHaveBeenCalledOnce();
});

it('binds the decision to one exact resolved proposal and withdraws it at the consent deadline', async () => {
  const f = await fixture();
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  const input = (await f.request()) as ResolvedLiveRequest;
  await expect(f.live.execute({ ...input, durationMinutes: 30 }, 'a', signal)).rejects.toThrow();
  expect(f.targets).not.toHaveBeenCalled();
  Object.assign(f.decision, { state: 'pending' });
  deadline.abort();
  await vi.waitFor(() => expect(f.withdraw).toHaveBeenCalledWith('a'));
  await expect(f.live.execute(input, 'a', signal)).rejects.toThrow();
  expect(f.targets).not.toHaveBeenCalled();
});

it('fails closed when host billing disappears and refuses stale approvals even after it returns', async () => {
  const f = await fixture();
  const input = await f.request();
  f.context.billingSource = '';
  f.refresh();
  expect(await f.live.service.status()).toEqual({ phase: 'unavailable' });
  f.stop.mockRejectedValueOnce(new Error('unconfirmed'));
  await expect(f.live.service.stop()).rejects.toThrow('unconfirmed');
  await expect(f.live.service.stop()).resolves.toBeUndefined();
  await expect(f.request()).rejects.toThrow('unavailable');
  f.context.billingSource = 'personal';
  f.refresh();
  await expect(f.live.execute(input, 'a', signal)).rejects.toThrow();
  expect(f.targets).not.toHaveBeenCalled();
});

it('discloses silent video storage and stops a cancelled caller before execution', async () => {
  const f = await fixture();
  await f.live.service.requestActivation({ ...proposal, retention: 'record' }, signal);
  const request = f.submit.mock.calls[0]![0];
  expect(request.description.summary).toContain('session artifacts');
  await expect(f.live.execute(request.input, undefined, signal)).rejects.toThrow();
  await expect(f.live.execute(request.input, 'a', AbortSignal.abort())).rejects.toThrow();
  expect(f.targets).toHaveBeenCalledOnce();
});

it('invalidates only the matching Live route for a grant-specific stop', async () => {
  const key = { activationAttemptId: 'attempt', grantId: 'grant' };
  const f = await fixture({
    currentGrant: () => key,
    stopGrant: async (target) => target.grantId === key.grantId,
  });
  await f.live.execute(await f.request(), 'a', signal);
  const lease = f.activate.mock.calls[0]![0];
  expect(await f.live.service.stopGrant!({ ...key, grantId: 'unrelated' })).toBe(false);
  expect(lease.signal.aborted).toBe(false);
  expect(await f.live.service.stopGrant!(key)).toBe(true);
  expect(lease.signal.aborted).toBe(true);
  expect(f.stop).not.toHaveBeenCalled();
});

it('reveals private details only for the pending activation and drops them on denial', async () => {
  const f = await fixture();
  const input = await f.request();
  f.decisionStatus.mockResolvedValueOnce({ ...f.decision, state: 'pending' });
  expect(await f.live.privateDetails('a', vi.fn(), { connectionId: 'c', channel: 'phone' })).toMatchObject({
    target: display,
    reason: proposal.reason,
  });
  Object.assign(f.decision, { state: 'denied' });
  f.changed();
  expect(await f.live.privateDetails('a', vi.fn(), { connectionId: 'c', channel: 'phone' })).toBeUndefined();
  Object.assign(f.decision, { state: 'running' });
  await expect(f.live.execute(input, 'a', signal)).rejects.toThrow();
});
