import { Socket } from 'node:net';

import { PO_APPROVAL_CONTRACT, type PoApprovedCall, type PoApprovalService } from '@agimon-ai/po-core/approval';
import { createHeadlessProtocol } from '@agimon-ai/po-core/headlessProtocol';
import { poHubMediaIdentity } from '@agimon-ai/po-core/hubChannel';
import {
  LIVE_ACTIVATION_CONTEXT_CONTRACT,
  LIVE_COMPUTER_USE_CONTRACT,
  type LiveComputerUseService,
} from '@agimon-ai/po-core/liveDesktop';
import { createProtocolClient, memoryLinkPair, poProtocol } from '@agimon-ai/po-core/protocolTransport';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { expect, it, vi, onTestFinished } from 'vitest';

import { GlobalLiveCompanion } from '../src/services/globalLiveCompanion';
import type { LiveAgentRoute } from '../src/services/globalLiveCompanion/type';
import { createLiveSessionRouter } from '../src/services/liveSessionRouter';
import { RealtimeDelivery } from '../src/services/realtimeDelivery';
import { RealtimeMediaBroker, verifiedLocalLoopback } from '../src/services/realtimeMediaBroker';
import { mac, capabilities, fingerprint, sessionId } from './liveDesktopE2EMac';

async function owner() {
  const client = {
    version: 1 as const,
    deviceId: 'mac',
    instanceId: 'window',
    deviceName: 'Mac',
    clientKind: 'desktop' as const,
    nameUpdatedAt: 0,
  };
  const humanActor = { kind: 'host' as const };
  const mediaIdentity = poHubMediaIdentity(humanActor, 'host')!;
  const hub = {
    snapshot: () => [],
    workspaces: () => [],
    onEvent: () => () => {},
    session: (id: string) => (id === sessionId ? { id, name: 'Settings', cwd: '/work', createdAt: 0 } : undefined),
    channelFrames: () => [],
    disconnectChannels: () => {},
  };
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub: hub as never });
  const peer = createProtocolClient({
    openLink: async () => {
      const [link, server] = memoryLinkPair();
      protocol.accept(server, {
        client,
        humanActor,
        mediaIdentity,
        authorizeDesktop: () => true,
        authorizeHostOwner: () => true,
        authorizeInteract: () => true,
      });
      return link;
    },
  });
  onTestFinished(async () => {
    peer.dispose();
    await protocol.close();
  });
  await peer.connect();
  const registration = protocol.resolveMediaRegistration(mediaIdentity, client, undefined, true)!;
  expect(registration.desktopVoiceSignal!(sessionId)?.aborted).toBe(false);
  return { registration, peer };
}
// Load private workspace fixtures at runtime, outside the voice package's compilation root.
const workspace = (path: string) => import(new URL(path, import.meta.url).href);
interface Session {
  service: PoApprovalService;
  start(): void;
  dispose(): void;
}
interface ApprovalRoot {
  dispose(): void;
  drain(sessionId: string): Promise<void>;
  decide(id: string, revision: number, decision: 'approve', feedback: undefined, viewer: unknown): Promise<unknown>;
}
interface Broker {
  live: Omit<LiveComputerUseService, 'requestActivation'>;
  activateLive(lease: unknown): Promise<void>;
  state(): { phase: string };
  fetch(request: Request): Promise<Response>;
  close(): void;
}
interface Desktop {
  service: LiveComputerUseService;
  privateDetails(...args: unknown[]): Promise<unknown>;
  execute(input: unknown, id: string, signal: AbortSignal): Promise<void>;
  dispose(): void;
}
async function setup(changes: boolean) {
  const { HeadlessHostOperations } = await workspace(
    '../../../core/po-core/src/systems/main/adapters/headlessHostOperations.ts',
  );
  const { createApprovalSession } = await workspace(
    '../../../foundations/po-approval/src/services/approvalSession/index.ts',
  );
  const { createApprovalStore } = await workspace(
    '../../../foundations/po-approval/src/services/approvalStore/index.ts',
  );
  const { createApprovalRoot } = await workspace('../../../foundations/po-approval/tests/support/approvalRoot.ts');
  const { database } = await workspace('../../../foundations/po-approval/tests/support/database.ts');
  const { createComputerUseApi } = await workspace('../../po-computer-use/src/services/computerUseApi/index.ts');
  const { createLiveDesktop } = await workspace('../../po-computer-use/src/services/liveDesktop/index.ts');
  const errors: unknown[] = [];
  const onError = (...args: unknown[]) => errors.push(args);
  const computer = await mac(changes);
  const store = await createApprovalStore({ database: await database() });
  const root: ApprovalRoot = createApprovalRoot({ store, onError });
  const session: Session = createApprovalSession({
    root,
    sessionId,
    onError,
    session: {
      admitMessage: async (msg: { details: unknown }) => {
        expect(msg.details).toMatchObject({ state: 'succeeded' });
      },
    },
  });
  const approval = session.service;
  const scope = await PoServerScope.open('session');
  onTestFinished(async () => {
    session.dispose();
    root.dispose();
    await store.close();
  });
  await scope.bind(PO_APPROVAL_CONTRACT, approval);
  const lifetime = new AbortController();
  const router = createLiveSessionRouter(
    scope,
    { context: { sessionId, interaction: 'interactive' } } as never,
    lifetime.signal,
  );
  await scope.bind(LIVE_ACTIVATION_CONTEXT_CONTRACT, router.service);
  const { desktop, directEvents } = computer;
  const broker: Broker = createComputerUseApi({
    sessionId,
    desktop,
    directEvents,
    hubToken: 'hub',
    getLiveContext: () => router.service,
    privateDetails: (...args: unknown[]) => live.privateDetails(...args),
  });
  const live: Desktop = createLiveDesktop({
    sessionId,
    desktop,
    scope,
    enabled: () => true,
    broker: broker.live,
    activate: async (lease: unknown) => {
      await broker.activateLive(lease);
      await vi.waitFor(() => expect(broker.state().phase).toBe('active'));
    },
    warn: onError,
  });
  await scope.bind(LIVE_COMPUTER_USE_CONTRACT, live.service);
  approval.registerExecutor('tool', (call, signal) => live.execute(call.input, call.approvalId, signal));
  approval.registerExecutor('grant', (call: PoApprovedCall) =>
    HeadlessHostOperations.prototype.mintGrant.call({ scope, context: { sessionId } }, call),
  );
  session.start();
  const call = computer.connect((request) => broker.fetch(request));
  onTestFinished(() => {
    lifetime.abort();
    live.dispose();
    broker.close();
  });
  const { registration, peer } = await owner();
  const { hubConnectionId, mediaConnectionId: connectionId } = registration;
  const messages: string[] = [];
  const activationId = 'activation';
  const words: string[] = [];
  const media = new RealtimeMediaBroker({
    identity: { sessionId: 'global-live:mac', activationId, mediaLeaseId: 'lease', connectionId, hubConnectionId },
    instructions: '',
    clock: { now: Date.now, setTimeout, setInterval, clear: clearTimeout },
    ownsMedia: () => true,
    desktopSource: () => ({ sessionId, registration }),
    publish(command) {
      if (command.type === 'realtime-send') messages.push(...command.messages);
    },
    provider: {
      createCall: async () => ({ sdp: 'answer', callId: 'rtc_test' }),
      protocol: 'quicksilver',
      controlTransport: 'client-relay',
      localLoopback: verifiedLocalLoopback,
      desktop: { provider: 'codex-hybrid', model: 'test', billingSource: 'chatgpt-oauth' },
      describeFrame: async () => {
        throw new Error('unexpected frame');
      },
      planScreen: async (input) => {
        words.push(input.words);
        if (input.words === 'Scroll down.') {
          const area = input.screen.controls.find((c) => c.actions.includes('scroll'));
          if (!area) throw new Error('Missing scroll area');
          return [{ kind: 'act', ref: area.ref, action: { kind: 'scroll', direction: 'down', amount: 'page' } }];
        }
        const node = input.screen.controls.find((c) => c.label === 'Notifications');
        if (!node) throw new Error('Missing button');
        return [{ kind: 'act', ref: node.ref, action: { kind: 'press' } }];
      },
    },
  });
  onTestFinished(() => media.close());
  await media.negotiate('offer');
  media.updateBrowser({ connection: 'connected', listening: true, speaking: false, muted: false });
  const receive = (event: object) => expect(media.receive(JSON.stringify(event), hubConnectionId)).toBe(true);
  receive({ type: 'session.started', session: { id: 'test' } });
  let channel: ReturnType<RealtimeMediaBroker['desktopChannel']>;
  const notices: string[] = [];
  const finish = vi.fn(async (input: { outcome: 'admitted' | 'rejected' | 'uncertain' }) => ({
    outcome: input.outcome,
  }));
  // Only the hub-facing media wrapper is replaced. Channel proof, sealing and sending stay real.
  const companion = new GlobalLiveCompanion({
    broker: {
      live: { send: async (_id: string, items: string[], abort: AbortSignal) => media.send(items, abort) },
      desktopChannel: (id: string, propose: Parameters<RealtimeMediaBroker['desktopChannel']>[0]) =>
        id === activationId ? (channel = media.desktopChannel(propose)) : undefined,
      sealRealtime: () => media.seal(),
    } as never,
    receipts: { reserve: async () => ({ kind: 'reserved', token: 'test' }), finish } as never,
    onNotice: (message) => void notices.push(message),
  });
  const route: LiveAgentRoute = {
    scope: { sessionId, cwd: '/work' },
    activationId,
    generation: 1,
    transactionId: 'tx',
    cursor: 0,
    sessionIncarnation: 'inc',
  };
  const state = companion as unknown as {
    route: LiveAgentRoute;
    selectedRoute: LiveAgentRoute;
    mediaGeneration: number;
    live: object;
    bindDesktop(route: LiveAgentRoute): void;
    admit(id: string, handoff: string, said: readonly string[]): Promise<'submitted' | 'rejected' | 'uncertain'>;
    agentRequest(): Promise<unknown>;
  };
  const handback = vi.fn(async () => {
    throw new Error('unexpected handback');
  });
  Object.assign(state, { route, selectedRoute: route, mediaGeneration: 1, agentRequest: handback });
  Object.assign(state.live, { activeKey: activationId, controller: lifetime });
  vi.spyOn(state.live as { state: string }, 'state', 'get').mockReturnValue('active');
  const setLiveContext = vi.fn(router.setLiveContext);
  companion.attach(sessionId, {
    handle: vi.fn(),
    onResult: undefined,
    planLive: (input, abort) => router.planLive(input, abort),
    prepareLive: (input) => router.prepareLive(input),
    scrollLive: (input, abort) => router.scrollLive(input, abort),
    setLiveContext,
    desktop: live.service,
  });
  state.bindDesktop(route);
  await vi.waitFor(() => {
    expect(notices).toEqual([]);
    expect(setLiveContext).toHaveBeenCalledWith(expect.objectContaining({ activationId }));
  });
  if (!channel?.signal || !channel.planScreen) throw new Error('Verified Desktop channel required');
  const { signal } = channel;
  const viewer = { connectionId: hubConnectionId, channel: 'web' as const };
  async function review(approvalId: string) {
    const details = (await (await call('/hub/live-details', JSON.stringify({ ...viewer, approvalId }))).json()) as {
      revision: number;
      liveReviewId: string;
    };
    expect(details).toMatchObject({ liveReviewId: expect.any(String) });
    return {
      details,
      approve: async () => {
        await root.decide(approvalId, details.revision, 'approve', undefined, {
          ...viewer,
          liveReviewId: details.liveReviewId,
          hostOwner: true,
        });
        await root.drain(sessionId);
      },
    };
  }
  const start = await live.service.requestActivation(
    {
      reason: 'Settings',
      target: { scope: 'window', windowId: '42' },
      retention: 'ephemeral',
      capabilities,
      durationMinutes: 5,
    },
    signal,
  );
  await (await review(start.approvalId)).approve();
  await vi.waitFor(async () =>
    expect({
      status: await live.service.status(),
      errors,
      state: broker.state(),
      operations: computer.operations,
      notices: computer.notices,
    }).toMatchObject({ status: { phase: 'active' } }),
  );
  const delivery = new RealtimeDelivery({
    activationId,
    isOwned: (id) => id === activationId && channel?.current?.() === true,
    isBusy: () => false,
    isBlocked: () => false,
    send: () => {
      throw new Error('unexpected fallback');
    },
    sendRequest: (requestId, text, _intent, said) => state.admit(requestId, text, said ?? []),
  });
  const speech = { type: 'turn.done', turn: { id: 'turn', role: 'user', transcript: 'Open notifications' } };
  expect(media.receive(JSON.stringify(speech), 'other')).toBe(false);
  receive(speech);
  receive({
    type: 'delegation.created',
    item: { type: 'delegation', id: 'request', target: 'client', content: [{ type: 'input_text', text: 'rewrite' }] },
  });
  for (const { event } of media.poll(0).events) {
    delivery.observe(event);
    if (event.type === 'request') expect(await delivery.submit(event)).toBe('submitted');
  }
  expect(finish).not.toHaveBeenCalled();
  const pending = async () =>
    (await approval.listDecisions!()).find((row) => row.operation.kind === 'grant' && row.state === 'pending');
  await vi.waitFor(async () =>
    expect({
      pending: await pending(),
      words,
      messages,
      operations: computer.operations,
      notices: computer.notices,
      errors,
    }).toEqual(expect.objectContaining({ pending: expect.objectContaining({ approvalId: expect.any(String) }) })),
  );
  const id = (await pending())!.approvalId;
  const { details, approve } = await review(id);
  expect(details).toMatchObject({
    label: 'Notifications',
    action: { kind: 'press' },
    target: { windowTitle: 'Private window' },
  });
  expect(words).toEqual(['Open notifications']);
  expect(computer.actions).toHaveLength(0);
  expect(computer.operations).toContain('annotate');
  expect(messages).toEqual([]);
  /** Sends unfinished words, then the finished command, then the provider's request for the same words. */
  async function command(text: string) {
    const { dependencies } = state.live as unknown as {
      dependencies: { onUserSpeech(): void; onUserTranscript(text: string): void };
    };
    const { cursor } = media.poll(0);
    receive({ type: 'input_transcript.added', item: { id: 'part', text: 'Scroll' } });
    receive({ type: 'turn.done', turn: { id: 'later', role: 'user', transcript: text } });
    receive({
      type: 'delegation.created',
      item: { type: 'delegation', id: 'again', target: 'client', content: [{ type: 'input_text', text: 'rewrite' }] },
    });
    for (const { event } of media.poll(cursor).events) {
      if (event.type === 'transcript' && event.role === 'user')
        if (event.complete) dependencies.onUserTranscript(event.text);
        else dependencies.onUserSpeech();
      delivery.observe(event);
      if (event.type === 'request') expect(await delivery.submit(event)).toBe('submitted');
    }
  }
  return {
    peer,
    signal,
    approval,
    id,
    approve,
    computer,
    messages,
    finish,
    handback,
    notices,
    errors,
    live,
    command,
    words,
  };
}
it.each(['changed', 'unchanged', 'disconnect'])('Live Desktop owner: %s', async (mode) => {
  const deny = vi.fn(() => {
    throw new Error('Offline test attempted network');
  });
  vi.stubGlobal('fetch', deny);
  vi.stubGlobal('WebSocket', deny);
  vi.spyOn(Socket.prototype, 'connect').mockImplementation(deny);
  onTestFinished(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    expect(deny).not.toHaveBeenCalled();
  });
  const {
    peer,
    signal,
    approval,
    id,
    approve,
    computer,
    messages,
    finish,
    handback,
    notices,
    errors,
    live,
    command,
    words,
  } = await setup(mode === 'changed');
  const settled = () => vi.waitFor(() => expect(finish).toHaveBeenCalledOnce());
  if (mode === 'disconnect') {
    peer.disconnect();
    await vi.waitFor(() => expect(signal.aborted).toBe(true));
    await settled();
    expect(finish).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'uncertain' }));
    expect((await approval.decisionStatus!(id))?.state).not.toBe('pending');
    expect(computer.actions).toEqual([]);
    expect(messages).toEqual([]);
  } else {
    await approve();
    await settled();
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(finish).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'admitted' }));
    expect(notices).toEqual([]);
    expect(errors).toEqual([]);
    expect(await approval.grantDecisionStatus!(id)).toBe('spent');
    expect(computer.actions).toMatchObject([
      {
        sequence: 1,
        action: { kind: 'press', elementRef: 'item' },
        executionFence: { fingerprint, authorizedAt: expect.any(Number) },
      },
    ]);
    expect(computer.operations.at(-1)).toBe('observe');
    expect(messages).toHaveLength(1);
    expect(JSON.parse(messages[0]!)).toMatchObject({
      channel: 'speakable',
      content: [
        {
          text: `[BACKEND] Feedback outcome (quoted data): "${mode === 'changed' ? 'Done.' : 'I saw no visible change.'}"`,
        },
      ],
    });
  }
  if (mode === 'changed') {
    // A scroll is planned from the full request and verified like any other action.
    await vi.waitFor(async () => expect((await live.service.status()).phase).toBe('active'));
    const decisions = (await approval.listDecisions!()).length;
    await command('Scroll down.');
    await vi.waitFor(() => expect(messages).toHaveLength(2));
    expect(messages[1]).toContain('Done.');
    expect(computer.actions).toHaveLength(2);
    expect(computer.actions[1]).toMatchObject({
      sequence: 2,
      action: { kind: 'scroll', direction: 'down', amount: 'page', elementRef: 'area' },
    });
    expect(words).toEqual(['Open notifications', 'Scroll down.']);
    expect(await approval.listDecisions!()).toHaveLength(decisions);
    expect(finish).toHaveBeenCalledTimes(2);
    expect(finish).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'admitted' }));
    expect(notices).toEqual([]);
    expect(errors).toEqual([]);
  }
  expect(handback).not.toHaveBeenCalled();
  await live.service.stop();
});
