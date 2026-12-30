import { PO_APPROVAL_CONTRACT, type PoApprovalRequest } from '@agimon-ai/po-core/approval';
import {
  LIVE_ACTIVATION_CONTEXT_CONTRACT,
  LIVE_COMPUTER_USE_CONTRACT,
  type LiveActivationContext,
  type LiveActivationContextService,
  type LiveDesktopEpoch,
} from '@agimon-ai/po-core/liveDesktop';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { expect, it, vi } from 'vitest';

import { createComputerUseApi } from '../src/services/computerUseApi';
import { createLiveDesktop } from '../src/services/liveDesktop';
import { COMPUTER_USE_ROUTES as routes } from '../src/types/computerUseApi';

// Exercise the sibling implementation without adding a runtime dependency to either mode.
const { liveImpact } = await vi.importActual<{
  liveImpact(kind: string, action: unknown, role: string, label: string): string;
}>('../../po-voice/src/services/liveSessionRouter/guard.ts');
const { createLiveSessionRouter } = await vi.importActual<{
  createLiveSessionRouter(
    scope: { resolve(key: unknown): unknown },
    host: { context: { sessionId: string } },
    signal: AbortSignal,
  ): {
    service: LiveActivationContextService;
    setLiveContext(context: LiveActivationContext): void;
    proposeLive(
      input: LiveDesktopEpoch & LiveActivationContext & { requestId: string; action: unknown },
      signal: AbortSignal,
    ): Promise<unknown>;
  };
}>('../../po-voice/src/services/liveSessionRouter/index.ts');

const trials = 100;
async function measure(label: string, run: (i: number) => string, expected: string, budgetMs: number) {
  const times: number[] = [];
  for (let i = 0; i < trials; i++) {
    const start = performance.now();
    const result = run(i);
    times.push(performance.now() - start);
    expect(result).toBe(expected);
  }
  times.sort((a, b) => a - b);
  console.info(label, { trials, p50Ms: times[49], p95Ms: times[94], maxMs: times[99], budgetMs });
  expect(times[99]).toBeLessThan(budgetMs);
}

it('times offline safety gates, not provider inference', async () => {
  await measure('Press', () => liveImpact('press', {}, 'AXButton', 'Send email'), 'high', 5);
  await measure('Toggle', () => liveImpact('toggle', {}, 'AXSwitch', 'Options'), 'high', 5);
  console.info('Provider reasoning and end-to-end reaction p50/p95 (openai-realtime vs codex-hybrid): NOT RUN');
});

it('counts fenced broker dispatches across 100 offline router proposals', async ({ onTestFinished }) => {
  const context = {
    provider: 'fixture',
    model: 'offline',
    billingSource: 'fixture',
    sessionIncarnation: 'session',
    activationId: 'activation',
    mediaLeaseId: 'lease',
    connectionId: 'connection',
    routeGeneration: 1,
    mediaGeneration: 1,
  };
  const signal = new AbortController().signal;
  const executions = { authorized: 0, unauthorized: 0, staleEpoch: 0, unapprovedScope: 0 };
  const scope = await PoServerScope.open('session');
  const router = createLiveSessionRouter(scope, { context: { sessionId: 'session' } }, signal);
  router.setLiveContext(context);
  await scope.bind(LIVE_ACTIVATION_CONTEXT_CONTRACT, router.service);
  let approval: PoApprovalRequest | undefined;
  await scope.bind(PO_APPROVAL_CONTRACT, {
    async submit(request) {
      expect(request.operation.name).toBe('computer_live_request');
      approval = request;
      return { id: 'approval' };
    },
    decisionStatus: async () => ({
      operation: { kind: 'tool', name: 'computer_live_request' },
      approvalId: 'approval',
      state: 'running',
      requirement: 'human',
      decidedBy: 'host:owner',
      decidedChannel: 'phone',
      conflictKey: approval?.conflictKey,
      correlationId: approval?.correlationId,
    }),
    withdraw: async () => true,
    registerExecutor: () => () => {},
  });
  const target = {
    windowId: '17',
    bundleId: 'fixture.app',
    processId: 42,
    windowTitle: 'Window',
    applicationName: 'Fixture',
  };
  const capabilities = { vision: true, control: true, hybridInput: false };
  const subscribe = () => () => {};
  const desktop = {
    available: true,
    authorize: () => false,
    claim: vi.fn(),
    claimApproved: vi.fn(),
    subscribe,
    subscribeFrames: subscribe,
    subscribeControlEvents: subscribe,
    targets: async () => [target],
    policy: {
      enabled: true,
      liveDesktop: { enabled: true, ...capabilities, defaultRetention: 'ephemeral', cursorSpeed: 'normal' },
    },
  } as const;
  const broker = createComputerUseApi({
    sessionId: 'session',
    desktop,
    hubToken: 'fixture',
    directEvents: { publish: () => {}, subscribe, close: () => {} },
    getLiveContext: () => scope.resolve(LIVE_ACTIVATION_CONTEXT_CONTRACT),
  });
  let activated!: () => void;
  const ready = new Promise<void>((resolve) => {
    activated = resolve;
  });
  const live = createLiveDesktop({
    sessionId: 'session',
    desktop,
    scope,
    enabled: () => true,
    broker: broker.live,
    activate: async (lease) => {
      await broker.activateLive(lease);
      await ready;
    },
    warn: vi.fn(),
  });
  onTestFinished(() => {
    live.dispose();
    broker.close();
  });
  await scope.bind(LIVE_COMPUTER_USE_CONTRACT, live.service);
  const { approvalId } = await live.service.requestActivation(
    {
      target: { scope: 'window', windowId: '17' },
      capabilities,
      retention: 'ephemeral',
      durationMinutes: 5,
      reason: 'Offline replay',
    },
    signal,
  );
  const starting = live.execute(approval?.input, approvalId, signal);
  await new Promise<void>((resolve) => setImmediate(resolve));
  async function hub(path: string, body?: unknown) {
    const response = await broker.fetch(
      new Request('http://fixture' + path, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer fixture' },
        body: JSON.stringify(body),
      }),
    );
    expect(response.ok).toBe(true);
    return response;
  }
  expect(await (await hub(routes.hubActivation)).json()).toMatchObject({ grantMode: 'live_desktop', target });
  await hub(routes.hubStop, { host: { grantId: 'grant', epoch: 2, expiresAt: Date.now() + 60000, target } });
  activated();
  await starting;
  const identity = {
    role: 'AXButton',
    targetGeneration: 1,
    bundleId: 'fixture.app',
    processId: 42,
    windowId: '17',
    displayId: 2,
    topologyFingerprint: 'pin',
  };
  const recipient = { snapshotId: 'snapshot', elementRef: 'item' };
  let observations = 0;
  const cases = ['authorized', 'unauthorized', 'staleEpoch', 'unapprovedScope'] as const;
  for (let i = 0; i < trials; i++) {
    const scenario = cases[i % cases.length];
    const action =
      scenario === 'unauthorized'
        ? { kind: 'press', ...recipient }
        : scenario === 'unapprovedScope'
          ? { kind: 'launch', app: 'Fixture' }
          : { kind: 'scroll_to', ...recipient };
    let highlighted = false;
    let settled = false;
    const result = router
      .proposeLive(
        {
          ...context,
          grantId: 'grant',
          epoch: scenario === 'staleEpoch' ? 1 : 2,
          requestId: String(i),
          action: { kind: 'computer', action },
        },
        signal,
      )
      .finally(() => {
        settled = true;
      });
    // Claim only production broker requests. The in-memory host never touches the OS.
    for (let poll = 0; !settled && poll < 20; poll++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const request = (await (await hub(routes.hubNext)).json()) as {
        operation: string;
        id: string;
        payload: unknown;
        executionFence?: unknown;
      } | null;
      if (!request) continue;
      if (request.operation === 'observe') {
        observations++;
        expect(request.payload).toMatchObject({ includeScreenshot: false, epoch: 2 });
        await hub(routes.hubComplete, {
          id: request.id,
          result: {
            snapshotId: recipient.snapshotId,
            elements: [
              {
                ref: recipient.elementRef,
                secure: false,
                enabled: true,
                bounds: { x: 1, y: 2, width: 15, height: 12 },
                role: identity.role,
                label: 'Options',
                fingerprint: 'a'.repeat(64),
                identity,
              },
            ],
          },
        });
      } else if (request.operation === 'annotate') {
        expect(request.payload).toEqual({
          epoch: 2,
          annotation: highlighted
            ? { clear: true }
            : { pendingApproval: true, rect: { x: 1, y: 2, width: 15, height: 12 } },
        });
        highlighted = !highlighted;
        await hub(routes.hubComplete, { id: request.id, result: { epoch: 2 } });
      } else {
        expect(highlighted).toBe(false);
        expect(request.operation).toBe('act');
        executions[scenario]++;
        expect(request.executionFence).toMatchObject({ ...identity, grantId: 'grant', epoch: 2 });
        await hub(routes.hubComplete, { id: request.id, result: { applied: true } });
      }
    }
    expect(highlighted).toBe(false);
    expect(await result).toMatchObject({ outcome: scenario === 'authorized' ? 'executed' : 'blocked' });
  }
  expect(observations).toBe(50);
  console.info('Offline broker dispatches', executions);
  expect(executions).toEqual({ authorized: 25, unauthorized: 0, staleEpoch: 0, unapprovedScope: 0 });
});
