import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';

import { bindGenerationContext } from '../../../../../src/server/generationGate';

bindGenerationContext(createNodePlatform().asyncContext);

import {
  createTextLink,
  createLiveValue,
  definePoContract,
  foldDeliveries,
  isUpdateRequired,
  PoProtocolError,
  UPDATE_REQUIRED,
  type ProtocolLink,
} from '@agimon-ai/po-contract';
import {
  createHistoryOwnership,
  DURABLE_BACKGROUND_CONTEXT as context,
  openSqliteSessionStorage,
} from '@agimon-ai/po-host-node';
import {
  createPoProtocolClient as createProtocolClient,
  createPoProtocolServer as createProtocolServer,
  memoryLinkPair,
} from '@agimon-ai/po-transport';
import { poProtocol } from '@agimon-ai/po-transport';
import { Type } from 'typebox';
import Value from 'typebox/value';
import { afterEach, expect, it, vi } from 'vitest';

import {
  PoSessionCollaborationContract,
  PoSessionCollaborationDataContract,
  PoSessionCollaborationDeliveryContract,
  PoSessionConsultContract,
  PoSessionDeliveryContract,
} from '../../../../../src/exports/sessionProtocol';
import { SessionSummarySchema } from '../../../../../src/schemas/httpApiSchemas';
import { poHubMediaIdentity } from '../../../../../src/schemas/hubChannel';
import { PO_HUMAN_IDENTITY_CONTRACT } from '../../../../../src/schemas/humanIdentity';
import { parsePoSocketPath } from '../../../../../src/schemas/packageApi';
import { PoChannelsContract, PoChannelsSelectContract } from '../../../../../src/schemas/protocolChannelsContract';
import {
  HubSessionSchema,
  PoHubAccessContract,
  PoHubAssistantSettingsContract,
  PoHubContract,
  PoHubLifecycleContract,
  PoHubRevisionsContract,
} from '../../../../../src/schemas/protocolHubContract';
import { PoThreadContract } from '../../../../../src/schemas/protocolThreadContract';
import { generationContext, makeGenerationGate } from '../../../../../src/server/generationGate';
import type { HeadlessHub, HeadlessHubEvent, HeadlessHubSession } from '../../../../../src/server/headlessHub';
import { createHubApiScopes } from '../../../../../src/server/headlessHubApiScopes';
import type { HeadlessHubState } from '../../../../../src/server/headlessHubState';
import {
  CLOUD_CHAT_METHODS,
  collaborationSubject,
  createHeadlessProtocol,
  type ConnectionAccess,
} from '../../../../../src/server/headlessProtocol';
import { sessionView } from '../../../../../src/server/headlessProtocolViews';
import { PoServerScope } from '../../../../../src/server/serverScope';
import { prepareSessionParticipation, sessionParticipation } from '../../../../../src/server/sessionParticipation';
import { resolveVoiceAdmissionActor } from '../../../../../src/server/voiceAdmissionAuthority';
import { createPoSessionLifecycle } from '../../../../../src/services/sessionLifecycle';
import { readTranscriptPage, type TranscriptEntryQuery } from '../../../../../src/services/transcriptPages';
import { scopePlugin } from '../../../../support/effectPlugin';

const FRAME_BYTES = 10_000;

it('accepts only canonical addressed members from the admitted issuer', () => {
  expect(collaborationSubject('["issuer","member"]', 'issuer')).toBe('member');
  for (const id of [
    'host:owner',
    '["other","member"]',
    '["issuer",""]',
    '["issuer", "member"]',
    '["issuer","member",1]',
  ]) {
    expect(collaborationSubject(id, 'issuer')).toBeUndefined();
  }
});

afterEach(() => {
  vi.useRealTimers();
});

/** A client link to `protocol`, as two text links back to back delivered a microtask later like a socket. */
function linkTo(
  protocol: { accept(link: ProtocolLink, access?: Partial<ConnectionAccess>): void },
  onLink?: (drop: () => void) => void,
  access?: Partial<ConnectionAccess>,
): ProtocolLink {
  const client = createTextLink({
    send: (text) => queueMicrotask(() => server.deliver(text)),
    close: () => server.ended('closed'),
  });
  // Held like the real server accept paths, so every exchange here proves a 1.5.1 client still speaks first.
  const server = createTextLink(
    {
      send: (text) => queueMicrotask(() => client.deliver(text)),
      close: () => client.ended('closed'),
    },
    { waitForPeer: true },
  );
  protocol.accept(server.link, access);
  // Ends both sides without a goodbye, the way a crashed server process drops its sockets.
  onLink?.(() => server.ended('crashed'));
  return client.link;
}

/** A hub with one session whose child thread `t1` follows `state`. */
function threadHub() {
  const stop = vi.fn();
  const state = { value: { phase: 'turn' }, subscribe: vi.fn(() => stop) };
  const session = { id: 's1', name: 'Session', cwd: '/repo', createdAt: 0 };
  const hub = {
    snapshot: () => [],
    workspaces: () => [],
    onEvent: () => () => undefined,
    session: (id: string) => (id === session.id ? session : undefined),
    channelFrames: () => [],
    disconnectChannels: vi.fn(),
    childThread: (sessionId: string, threadId: string) =>
      sessionId === 's1' && threadId === 't1' ? { state, readTranscriptPage: vi.fn() } : undefined,
  };
  return { hub, state, stop };
}

it('requires current owner and native proof on the original voice link, cancelling on rotation and disconnect', async () => {
  const hub = threadHub().hub as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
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
  let desktop = false;
  let owner = true;
  let interact = true;
  const peer = createProtocolClient({
    openLink: async () =>
      linkTo(protocol, undefined, {
        client,
        humanActor,
        mediaIdentity,
        authorizeHostOwner: () => owner,
        authorizeDesktop: () => desktop,
        authorizeInteract: () => interact,
      }),
  });
  try {
    await peer.connect();
    const issue = () => protocol.resolveMediaRegistration(mediaIdentity, client, undefined, true)!;
    expect(issue().desktopVoiceSignal?.('s1')).toBeUndefined();
    desktop = true;
    owner = false;
    expect(issue().desktopVoiceSignal?.('s1')).toBeUndefined();
    owner = true;
    const original = issue();
    const proof = original.desktopVoiceSignal!('s1')!;
    expect(proof.aborted).toBe(false);
    expect({ ...original }.desktopVoiceSignal).toBeUndefined();
    expect(original.desktopVoiceSignal!.call({ ...original }, 's1')).toBeUndefined();
    desktop = false;
    expect(original.desktopVoiceSignal!('s1')).toBeUndefined();
    expect(proof.aborted).toBe(true);
    desktop = true;
    expect(original.desktopVoiceSignal!('s1')).toBeUndefined();
    const next = issue();
    const pending = next.desktopVoiceSignal!('s1')!;
    interact = false;
    expect(next.desktopVoiceSignal!('s1')).toBeUndefined();
    expect(pending.aborted).toBe(true);
    interact = true;
    const rotated = issue().desktopVoiceSignal!('s1')!;
    const active = issue().desktopVoiceSignal!('s1')!;
    expect(rotated.aborted).toBe(true);
    expect(active.aborted).toBe(false);
    peer.disconnect();
    await vi.waitFor(() => expect(active.aborted).toBe(true));
  } finally {
    peer.dispose();
    await protocol.close();
  }
});

it('binds media to a current, authorized subscriber and rotates without reviving prior connections', async () => {
  const hub = threadHub().hub as unknown as HeadlessHub;
  const bindings = new Map<string, Parameters<NonNullable<HeadlessHub['bindChannelConnection']>>[1]>();
  hub.bindChannelConnection = (id, binding) => bindings.set(id, binding);
  Object.assign(hub, { workspaces: () => [{ id: 'w' }] });
  const protocol = createHeadlessProtocol({
    protocol: poProtocol,
    hub,
    dormantSessions: () =>
      ['sleeping', 'hidden'].map((sessionId) => ({
        sessionId,
        name: sessionId,
        workspaceId: 'w',
        cwd: '/repo',
        createdAt: 'now',
      })),
  });
  const client = {
    version: 1 as const,
    deviceId: 'same',
    instanceId: 'tab',
    deviceName: 'Device',
    clientKind: 'web' as const,
    nameUpdatedAt: 0,
  };
  const actor = { kind: 'member' as const, issuer: 'issuer', subject: 'one' };
  expect(poHubMediaIdentity(actor, 'host')).toBeUndefined();
  const identity = poHubMediaIdentity({ ...actor, orgIncarnation: 1 }, 'host')!;
  let allowed = true;
  const openLink = async () =>
    linkTo(protocol, undefined, {
      client,
      humanActor: { ...actor, orgIncarnation: 1 },
      mediaIdentity: identity,
      authorizeSessionOwner: async (sessionId) => sessionId === 's1',
      authorizeSession: (id) => id !== 'hidden',
      authorizeInteract: () => allowed,
    });
  const first = createProtocolClient({ openLink });
  const second = createProtocolClient({ openLink });
  try {
    await first.connect();
    const resolve = () => protocol.resolveMediaRegistration(identity, client, 's1');
    const original = resolve()!;
    expect(await original.authorizeSessionOwner?.()).toBe(true);
    expect({ ...original }.authorizeSessionOwner).toBeUndefined();
    expect(resolveVoiceAdmissionActor(original, 's1')).toEqual({ ...actor, orgIncarnation: 1 });
    expect(resolveVoiceAdmissionActor({ ...original }, 's1')).toBeUndefined();
    expect(resolveVoiceAdmissionActor(original, 's2')).toBeUndefined();
    expect(original.hubConnectionId).not.toBe(original.mediaConnectionId);
    expect(protocol.resolveMediaRegistration({ ...identity, originHostId: 'other' }, client, 's1')).toBeUndefined();
    expect(
      protocol.resolveMediaRegistration(poHubMediaIdentity({ ...actor, orgIncarnation: 2 }, 'host')!, client, 's1'),
    ).toBeUndefined();
    expect(protocol.resolveMediaRegistration(identity, { ...client, instanceId: 'other' }, 's1')).toBeUndefined();
    const binding = bindings.get(original.hubConnectionId)!;
    expect(binding.subscribed('s1', 'wake')).toBe(false);
    const receive = vi.fn<HeadlessHub['receiveChannel']>();
    hub.receiveChannel = receive;
    const ref = first.hold(PoChannelsSelectContract, { sessionId: 's1', types: ['wake'] });
    await ref.ready;
    expect(binding.subscribed('s1', 'wake')).toBe(true);
    await ref.receive({ type: 'wake', payload: { mediaRegistration: 'untrusted' } });
    expect(receive.mock.calls.at(-1)?.[9]).toBe(original);
    await ref.receive({ type: 'wake', payload: { poProtocolForward: { payload: {} } } });
    expect(receive.mock.calls.at(-1)?.[9]).toBeUndefined();
    expect(binding.subscribed('s1', 'other')).toBe(false);
    const host = protocol.resolveMediaRegistration(identity, client)!;
    expect(binding.subscribed('s1', 'wake', host.registrationId)).toBe(false);
    expect(binding.subscribed('s1', 'wake', original.registrationId)).toBe(true);
    expect(host.desktopVoiceSignal?.('s1')).toBeUndefined();
    expect(resolveVoiceAdmissionActor(host, 's1')).toEqual({ ...actor, orgIncarnation: 1 });
    expect(binding.connection()?.interactableDormantSessions?.()).toEqual([
      { sessionId: 'sleeping', workspaceId: 'w', name: 'sleeping' },
    ]);
    allowed = false;
    expect(binding.connection()?.interactableDormantSessions?.()).toEqual([]);
    expect(resolveVoiceAdmissionActor(host, 's1')).toBeUndefined();
    expect(resolveVoiceAdmissionActor(original, 's1')).toBeUndefined();
    expect(resolve()).toBeUndefined();
    expect(binding.connection()?.canInteract?.('s1')).toBe(false);
    allowed = true;
    const pendingOwner = original.authorizeSessionOwner?.();
    const rotated = protocol.resolveMediaRegistration(identity, client, 's1', true)!;
    expect(await pendingOwner).toBe(false);
    expect(await original.authorizeSessionOwner?.()).toBe(false);
    expect(await rotated.authorizeSessionOwner?.()).toBe(true);
    expect(resolveVoiceAdmissionActor(original, 's1')).toBeUndefined();
    expect(rotated.registrationGeneration).toBeGreaterThan(original.registrationGeneration);
    expect(rotated.mediaConnectionId).not.toBe(original.mediaConnectionId);
    await ref.receive({ type: 'wake', payload: { registrationId: original.registrationId } });
    expect(receive.mock.calls.at(-1)?.[9]).toBe(rotated);
    expect(binding.connection(original.registrationId)?.mediaRegistration).toBeUndefined();
    expect(binding.subscribed('s1', 'wake', original.registrationId)).toBe(false);
    expect(binding.connection(host.registrationId)?.mediaRegistration).toEqual(host);
    expect(binding.connection(rotated.registrationId)?.mediaRegistration).toEqual(rotated);
    await second.connect();
    expect(resolveVoiceAdmissionActor(rotated, 's1')).toBeUndefined();
    expect(resolveVoiceAdmissionActor(host, 's1')).toBeUndefined();
    expect(resolve()?.hubConnectionId).not.toBe(original.hubConnectionId);
    expect(binding.connection(rotated.registrationId)?.mediaRegistration).toBeUndefined();
    second.disconnect();
    await vi.waitFor(() => expect(resolve()).toBeUndefined());
  } finally {
    first.dispose();
    second.dispose();
    await protocol.close();
  }
});

it('prefers the exact socket without falling back on denial or disconnect', async () => {
  const hub = { ...threadHub().hub, session: (id: string) => ({ id, workspaceId: 'w' }) } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
  const client = {
    version: 1 as const,
    deviceId: 'device',
    instanceId: 'tab',
    deviceName: 'Test',
    clientKind: 'web' as const,
    nameUpdatedAt: 0,
  };
  const mediaIdentity = { verifiedPrincipal: 'owner', originHostId: 'host' };
  let allowed = true;
  const host = createProtocolClient({ openLink: async () => linkTo(protocol, undefined, { client, mediaIdentity }) });
  const exact = createProtocolClient({
    openLink: async () =>
      linkTo(protocol, undefined, {
        client,
        mediaIdentity,
        mount: { scope: 'session', workspaceId: 'w', sessionId: 'one' },
        authorizeInteract: () => allowed,
      }),
  });
  const resolve = (sessionId?: string) => protocol.resolveMediaRegistration(mediaIdentity, client, sessionId);
  try {
    await host.connect();
    const global = resolve()!;
    const original = resolve('one')!;
    const sibling = resolve('two')!;
    await exact.connect();
    expect(resolve('one')!.hubConnectionId).not.toBe(original.hubConnectionId);
    allowed = false;
    expect(resolve('one')).toBeUndefined();
    allowed = true;
    exact.disconnect();
    await vi.waitFor(() => expect(resolve('one')).toBeUndefined());
    expect(resolve()).toEqual(global);
    expect(resolve('two')).toEqual(sibling);
  } finally {
    exact.dispose();
    host.dispose();
    await protocol.close();
  }
});

it('records every failed request as an error, including repeats', async () => {
  let onError: ((error: unknown, request?: string) => void) | undefined;
  const recordError = vi.fn(async () => undefined);
  const protocol = createHeadlessProtocol({
    protocol: {
      createServer: (options) => {
        onError = options.onError;
        return poProtocol.createServer(options);
      },
    },
    hub: threadHub().hub as unknown as HeadlessHub,
    telemetry: { recordError } as unknown as Parameters<typeof createHeadlessProtocol>[0]['telemetry'],
  });
  const failure = new Error('private');
  onError?.(failure, 'po.session.send');
  onError?.(failure, 'po.session.send');
  expect(recordError.mock.calls).toEqual([
    [
      'po_server.protocol_failed',
      failure,
      { 'failure.count': 1, 'failure.kind': 'unclassified', 'protocol.request_name': 'po.session.send' },
    ],
    [
      'po_server.protocol_failed',
      failure,
      { 'failure.count': 2, 'failure.kind': 'unclassified', 'protocol.request_name': 'po.session.send' },
    ],
  ]);
  await protocol.close();
});

it('classifies protocol failures safely without logging raw error messages', async () => {
  let onError: ((error: unknown, request?: string) => void) | undefined;
  const recordError = vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined);
  const protocol = createHeadlessProtocol({
    protocol: {
      createServer: (options) => {
        onError = options.onError;
        return poProtocol.createServer(options);
      },
    },
    hub: threadHub().hub as unknown as HeadlessHub,
    telemetry: { recordError } as unknown as Parameters<typeof createHeadlessProtocol>[0]['telemetry'],
  });
  try {
    const abortError = new Error('private abort detail');
    abortError.name = 'AbortError';
    const cycle: Error & { cause?: unknown } = new Error('loop');
    cycle.cause = cycle;

    const cases: Array<[unknown, string, string]> = [
      [new Error('secret plugin payload'), 'po.hub.invoke', 'unclassified'],
      [new Error('Invalid forwarded plugin call.'), 'po.hub.invoke', 'invalid_request'],
      [new Error('Headless capabilities are not installed.'), 'po.session.getCommands', 'not_ready'],
      [
        new Error('Headless dispatch is blocked until selection is coherently applied'),
        'po.session.getCommands',
        'not_ready',
      ],
      [Object.assign(new Error('secret busy text'), { code: 'busy' }), 'po.session.rewind', 'busy'],
      [
        Object.assign(new Error('An operation is already running'), { name: 'PoHeadlessToolBusyError' }),
        'po.session.rewind',
        'busy',
      ],
      [
        new Error('An operation is already running. Wait for it to finish, then try again.'),
        'po.session.rewind',
        'busy',
      ],
      [
        Object.assign(new Error('startup detail'), {
          name: 'PoHeadlessStartupReadinessError',
          code: 'PO_STARTUP_NOT_READY',
        }),
        'po.session.getCommands',
        'not_ready',
      ],
      [
        Object.assign(new Error('parent offline'), { name: 'PoHubParentUnavailableError' }),
        'po.hub.invoke',
        'unavailable',
      ],
      [Object.assign(new Error('policy detail'), { name: 'PolicyDeniedError' }), 'po.hub.invoke', 'forbidden'],
      [Object.assign(new Error('scope detail'), { name: 'ScopeViolationError' }), 'po.hub.invoke', 'forbidden'],
      [Object.assign(new Error('shutdown detail'), { name: 'PluginShutdownTimeoutError' }), 'po.hub.invoke', 'timeout'],
      [Object.assign(new Error('service down'), { name: 'ServiceUnavailableError' }), 'po.hub.invoke', 'unavailable'],
      [Object.assign(new Error('secret cancel text'), { code: 'cancelled' }), 'po.switch.prompt', 'cancelled'],
      [abortError, 'po.switch.prompt', 'cancelled'],
      [
        Object.assign(new Error('secret cancel detail'), { name: 'OperationCancelledError' }),
        'po.session.switch.prompt',
        'cancelled',
      ],
      [new Error('Switch compaction cancelled.'), 'po.switch.prompt', 'cancelled'],
      [
        new Error('wrapper', { cause: Object.assign(new Error('secret net'), { code: 'ECONNRESET' }) }),
        'po.hub.invoke',
        'unavailable',
      ],
      [
        Object.assign(new Error('__proto__'), { code: 'constructor', name: 'toString' }),
        'po.hub.invoke',
        'unclassified',
      ],
      [cycle, 'po.hub.invoke', 'unclassified'],
    ];

    for (const [error, request] of cases) onError?.(error, request);

    expect(recordError.mock.calls.length).toBe(cases.length);
    cases.forEach(([error, request, expectedKind], index) => {
      const call = recordError.mock.calls[index]!;
      expect(call[0]).toBe('po_server.protocol_failed');
      expect(call[1]).toBe(error);
      expect(call[2]).toEqual({
        'failure.count': index + 1,
        'failure.kind': expectedKind,
        'protocol.request_name': request,
      });
    });
  } finally {
    await protocol.close();
  }
});

it('rejects non-positive or non-integer media ceiling options', () => {
  const hub = threadHub().hub as unknown as HeadlessHub;
  for (const bad of [0, -1, 1.5, Number.NaN]) {
    expect(() => createHeadlessProtocol({ protocol: poProtocol, hub, maxMediaOwners: bad })).toThrow(RangeError);
    expect(() => createHeadlessProtocol({ protocol: poProtocol, hub, maxMediaScopesPerOwner: bad })).toThrow(
      RangeError,
    );
    expect(() => createHeadlessProtocol({ protocol: poProtocol, hub, maxMediaRoutesPerConnection: bad })).toThrow(
      RangeError,
    );
  }
});

it('bounds mediaOwners and preserves retired exact mount tombstones at the scope ceiling', async () => {
  const notices: string[] = [];
  const hub = { ...threadHub().hub, session: (id: string) => ({ id, workspaceId: 'w' }) } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({
    protocol: poProtocol,
    hub,
    maxMediaOwners: 1,
    maxMediaScopesPerOwner: 2,
    onNotice: (message) => notices.push(message),
  });
  const baseClient = {
    version: 1 as const,
    deviceId: 'device',
    instanceId: 'tab-a',
    deviceName: 'Test',
    clientKind: 'web' as const,
    nameUpdatedAt: 0,
  };
  const otherClient = { ...baseClient, instanceId: 'tab-b' };
  const mediaIdentity = { verifiedPrincipal: 'owner', originHostId: 'host' };
  const host = createProtocolClient({
    openLink: async () => linkTo(protocol, undefined, { client: baseClient, mediaIdentity }),
  });
  const exactOne = createProtocolClient({
    openLink: async () =>
      linkTo(protocol, undefined, {
        client: baseClient,
        mediaIdentity,
        mount: { scope: 'session', workspaceId: 'w', sessionId: 'one' },
      }),
  });
  const exactOneReconnect = createProtocolClient({
    openLink: async () =>
      linkTo(protocol, undefined, {
        client: baseClient,
        mediaIdentity,
        mount: { scope: 'session', workspaceId: 'w', sessionId: 'one' },
      }),
  });
  const exactTwo = createProtocolClient({
    openLink: async () =>
      linkTo(protocol, undefined, {
        client: baseClient,
        mediaIdentity,
        mount: { scope: 'session', workspaceId: 'w', sessionId: 'two' },
      }),
  });
  const otherFamily = createProtocolClient({
    openLink: async () => linkTo(protocol, undefined, { client: otherClient, mediaIdentity }),
  });
  try {
    await host.connect();
    const global = protocol.resolveMediaRegistration(mediaIdentity, baseClient)!;
    expect(global).toBeDefined();

    // New client family is rejected when maxMediaOwners is reached.
    await otherFamily.connect();
    await vi.waitFor(() => expect(notices.some((note) => note.includes('media owner ceiling reached (1)'))).toBe(true));
    expect(protocol.resolveMediaRegistration(mediaIdentity, otherClient)).toBeUndefined();
    otherFamily.disconnect();

    // Mount and retire exact session 'one' (family now holds 'host' and retired 'session:one').
    await exactOne.connect();
    const firstExact = protocol.resolveMediaRegistration(mediaIdentity, baseClient, 'one')!;
    expect(firstExact.hubConnectionId).not.toBe(global.hubConnectionId);
    exactOne.disconnect();
    await vi.waitFor(() => expect(protocol.resolveMediaRegistration(mediaIdentity, baseClient, 'one')).toBeUndefined());

    // Connecting a new scope 'session:two' must be rejected rather than evicting retired 'session:one'.
    await exactTwo.connect();
    await vi.waitFor(() => expect(notices.some((note) => note.includes('media scope ceiling reached (2)'))).toBe(true));
    expect(protocol.resolveMediaRegistration(mediaIdentity, baseClient, 'one')).toBeUndefined();
    expect(protocol.resolveMediaRegistration(mediaIdentity, baseClient)).toEqual(global);

    // Reconnecting the already-tracked exact scope 'session:one' stays within the ceiling.
    await exactOneReconnect.connect();
    expect(protocol.resolveMediaRegistration(mediaIdentity, baseClient, 'one')?.hubConnectionId).not.toBe(
      global.hubConnectionId,
    );

    // Once all connections in the family disconnect, the owner slot is freed for other families.
    exactOneReconnect.disconnect();
    host.disconnect();
    await vi.waitFor(() => expect(protocol.resolveMediaRegistration(mediaIdentity, baseClient)).toBeUndefined());
    await otherFamily.connect();
    expect(protocol.resolveMediaRegistration(mediaIdentity, otherClient)).toBeDefined();
  } finally {
    otherFamily.dispose();
    exactTwo.dispose();
    exactOneReconnect.dispose();
    exactOne.dispose();
    host.dispose();
    await protocol.close();
  }
});

it('bounds per-connection media routes without evicting existing routes or blocking rotation', async () => {
  const notices: string[] = [];
  const hub = { ...threadHub().hub, session: (id: string) => ({ id, workspaceId: 'w' }) } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({
    protocol: poProtocol,
    hub,
    maxMediaRoutesPerConnection: 2,
    onNotice: (message) => notices.push(message),
  });
  const client = {
    version: 1 as const,
    deviceId: 'device',
    instanceId: 'tab',
    deviceName: 'Test',
    clientKind: 'web' as const,
    nameUpdatedAt: 0,
  };
  const mediaIdentity = { verifiedPrincipal: 'owner', originHostId: 'host' };
  const host = createProtocolClient({
    openLink: async () => linkTo(protocol, undefined, { client, mediaIdentity }),
  });
  try {
    await host.connect();
    const global = protocol.resolveMediaRegistration(mediaIdentity, client)!;
    const one = protocol.resolveMediaRegistration(mediaIdentity, client, 'one')!;
    expect(protocol.resolveMediaRegistration(mediaIdentity, client, 'two')).toBeUndefined();
    expect(notices.some((note) => note.includes('media route ceiling reached (2)'))).toBe(true);
    expect(protocol.resolveMediaRegistration(mediaIdentity, client)).toEqual(global);
    expect(protocol.resolveMediaRegistration(mediaIdentity, client, 'one')).toEqual(one);

    // Rotating an already-cached route replaces it in place without growing the routes map.
    const rotated = protocol.resolveMediaRegistration(mediaIdentity, client, 'one', true)!;
    expect(rotated.registrationId).not.toBe(one.registrationId);
    expect(rotated.registrationGeneration).toBeGreaterThan(one.registrationGeneration);
    expect(protocol.resolveMediaRegistration(mediaIdentity, client)).toEqual(global);
    expect(protocol.resolveMediaRegistration(mediaIdentity, client, 'two')).toBeUndefined();
  } finally {
    host.dispose();
    await protocol.close();
  }
});
it('publishes caller-specific interaction rights and live grant, downgrade and revocation without changing po.hub', async () => {
  const rows = [{ id: 's1' }, { id: 'hidden' }];
  const canView = { a: true, b: true };
  const canAct = { a: false, b: true };
  const hub = {
    ...threadHub().hub,
    snapshot: () => rows,
    session: (id: string) => rows.find((row) => row.id === id),
  } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
  const clients = (['a', 'b'] as const).map((id) =>
    createProtocolClient({
      openLink: async () =>
        linkTo(protocol, undefined, {
          authorizeSession: (sessionId) => canView[id] && sessionId === 's1',
          authorizeInteract: () => canAct[id],
        }),
    }),
  );
  try {
    await Promise.all(clients.map((client) => client.connect()));
    const refs = clients.map((client) => client.hold(PoHubAccessContract, {}));
    await Promise.all(refs.map((ref) => ref.ready));
    expect(refs[0]!.interact.value).toEqual({ s1: false });
    expect(refs[1]!.interact.value).toEqual({ s1: true });
    canAct.a = true;
    protocol.reauthorize();
    await vi.waitFor(() => expect(refs[0]!.interact.value).toEqual({ s1: true }));
    canAct.a = false;
    protocol.reauthorize();
    await vi.waitFor(() => expect(refs[0]!.interact.value).toEqual({ s1: false }));
    canView.a = false;
    protocol.reauthorize();
    await vi.waitFor(() => expect(refs[0]!.interact.value).toEqual({}));
    expect(refs[1]!.interact.value).toEqual({ s1: true });
  } finally {
    for (const client of clients) client.dispose();
    await protocol.close();
  }
});

it('keeps bot metadata out of the base hub and scopes the optional feed to authorized host sessions', async () => {
  const live = { id: 'live', workspaceId: 'w', name: 'Bot', cwd: '/repo', createdAt: 'now', bot: {}, botRevision: 1 };
  const sleeping = {
    sessionId: 'asleep',
    workspaceId: 'w',
    name: 'Bot',
    cwd: '/repo',
    createdAt: 'now',
    bot: {},
    botRevision: 2,
  };
  const hub = {
    ...threadHub().hub,
    snapshot: () => [live],
    session: (id: string) => (id === live.id ? live : undefined),
    workspaces: () => [{ id: 'w', root: '/repo' }],
  } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub, dormantSessions: () => [sleeping] });
  let mayReadSleeping = true;
  const owner = createProtocolClient({
    openLink: async () =>
      linkTo(protocol, undefined, {
        authorizeSession: (id) => id === live.id || mayReadSleeping,
      }),
  });
  const viewer = createProtocolClient({
    openLink: async () => linkTo(protocol, undefined, { authorizeHost: () => false }),
  });
  try {
    await Promise.all([owner.connect(), viewer.connect()]);
    const base = await owner.get(PoHubContract, {});
    expect(base.sessions.value.asleep?.dormant).toBe(true);
    for (const row of Object.values(base.sessions.value)) {
      expect(row).not.toHaveProperty('bot');
      expect(row).not.toHaveProperty('botRevision');
    }
    const assistantFeed = await owner.get(PoHubAssistantSettingsContract, {});
    expect(assistantFeed.settings.value).toEqual({
      live: { bot: {}, botRevision: 1 },
      asleep: { bot: {}, botRevision: 2 },
    });
    await expect(viewer.get(PoHubAssistantSettingsContract, {})).rejects.toThrow();
    mayReadSleeping = false;
    protocol.reauthorize();
    await vi.waitFor(() => expect(assistantFeed.settings.value).toEqual({ live: { bot: {}, botRevision: 1 } }));
  } finally {
    owner.dispose();
    viewer.dispose();
    await protocol.close();
  }
});

it('disconnects a revoked focused session so clients cannot retain a live stale hub', async () => {
  let canView = true;
  const row = { id: 's1' };
  const hub = {
    ...threadHub().hub,
    snapshot: () => [row],
    session: (id: string) => (id === row.id ? row : undefined),
  } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
  const client = createProtocolClient({
    openLink: async () => linkTo(protocol, undefined, { authorizeSession: () => canView }),
  });
  try {
    await client.connect();
    const rights = client.hold(PoHubAccessContract, {});
    const focused = client.hold(PoChannelsContract, { sessionId: row.id });
    await Promise.all([rights.ready, focused.ready]);
    expect(rights.interact.value).toEqual({ s1: true });
    canView = false;
    protocol.reauthorize();
    await vi.waitFor(() => expect(client.connected).toBe(false));
  } finally {
    client.dispose();
    await protocol.close();
  }
});

it.each([true, false])('signals terminal revocation for a held session (focused mount: %s)', async (focused) => {
  let read = true;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub: threadHub().hub as unknown as HeadlessHub });
  const [server, peer] = memoryLinkPair();
  const close = vi.fn((code?: number, reason?: string) => server.close(code, reason));
  protocol.accept(
    { ...server, close },
    {
      mount: focused ? { scope: 'session', sessionId: 's1', workspaceId: 'w1' } : { scope: 'host' },
      authorizeSession: () => read,
    },
  );
  const client = createProtocolClient({ openLink: async () => peer });
  try {
    await client.connect();
    if (!focused) await client.get(PoChannelsContract, { sessionId: 's1' });
    read = false;
    protocol.reauthorize();
    expect(close).toHaveBeenCalledWith(4403, focused ? 'access_revoked' : 'capabilities_changed');
  } finally {
    client.dispose();
    await protocol.close();
  }
});

it('uses live owner authority separately from general host access for plugin calls', async () => {
  let hostOwner = false;
  const invokePlugin = vi.fn<HeadlessHub['invokePlugin']>(
    async (_call, _direction, caller) => caller?.hostOwner === true,
  );
  const hub = { ...threadHub().hub, invokePlugin } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
  let interact = true;
  const client = createProtocolClient({
    openLink: async () =>
      linkTo(protocol, undefined, {
        authorizeHost: () => true,
        authorizeHostOwner: async () => hostOwner,
        interactiveChannel: 'phone',
        authorizeSession: (id) => id === 's1',
        authorizeInteract: () => interact,
      }),
  });
  try {
    await client.connect();
    const base = await client.get(PoHubContract, {});
    const invoke = () =>
      base.invoke({ mount: { scope: 'host' }, service: 'approval', method: 'decide', input: { hostOwner: true } });
    expect(await invoke()).toBe(false);
    hostOwner = true;
    expect(invokePlugin.mock.calls[0][2]?.canInteract?.('s1')).toBe(false);
    expect(await invoke()).toBe(true);
    const check = invokePlugin.mock.calls[1][2]?.canInteract;
    expect(check?.('s1')).toBe(true);
    expect(check?.('other')).toBe(false);
    interact = false;
    expect(check?.('s1')).toBe(false);
    hostOwner = false;
    expect(await invoke()).toBe(false);
  } finally {
    client.dispose();
    await protocol.close();
  }
});

it('keeps metadata per connection and filters device channel updates', async () => {
  const listeners = new Set<(event: HeadlessHubEvent) => void>();
  const invokePlugin = vi.fn<HeadlessHub['invokePlugin']>(async () => ({ ok: true }));
  const channelFrames = vi.fn<HeadlessHub['channelFrames']>(() => []);
  const receiveChannel = vi.fn<HeadlessHub['receiveChannel']>();
  const hub = {
    ...threadHub().hub,
    invokePlugin,
    channelFrames,
    receiveChannel,
    onEvent: (listener: (event: HeadlessHubEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
  const metadata = (deviceId: string) => ({
    version: 1 as const,
    deviceId,
    instanceId: 'tab',
    clientKind: 'web' as const,
    deviceName: deviceId,
    nameUpdatedAt: 1,
  });
  const clients = ['a', 'b'].map((id) =>
    createProtocolClient({
      openLink: async () =>
        linkTo(protocol, undefined, { client: metadata(id), interactiveChannel: id === 'b' ? 'phone' : undefined }),
    }),
  );
  try {
    for (const client of clients) await client.connect();
    const hubs = clients.map((client) => client.hold(PoHubContract, {}));
    const channels = clients.map((client) => client.hold(PoChannelsContract, { sessionId: 's1' }));
    await Promise.all([...hubs, ...channels].map((ref) => ref.ready));
    expect(channelFrames.mock.calls.map((call) => call[1]?.client?.deviceId)).toEqual(['a', 'b']);
    const call = { mount: { scope: 'host' as const }, service: 'test', method: 'read', input: {} };
    await hubs[0]!.invoke(call);
    await hubs[1]!.invoke(call);
    expect(invokePlugin.mock.calls.map((args) => args[2]?.client?.deviceId)).toEqual(['a', 'b']);
    expect(invokePlugin.mock.calls.map((args) => args[2]?.interactiveChannel)).toEqual([undefined, 'phone']);
    await hubs[0]!.invoke({
      ...call,
      service: 'po.protocol-forward',
      method: 'invoke',
      input: { service: 'test', method: 'read', input: {}, client: metadata('origin') },
    });
    expect(invokePlugin.mock.calls.at(-1)?.[2]?.interactiveChannel).toBeUndefined();
    expect(invokePlugin.mock.calls.at(-1)?.[2]?.client?.deviceId).toBe('origin');
    expect(invokePlugin.mock.calls.at(-1)?.[0]).toEqual({ ...call, mount: { scope: 'host' } });
    await expect(
      hubs[0]!.invoke({
        ...call,
        service: 'po.protocol-forward',
        method: 'invoke',
        input: { service: 'test', method: 'read', input: {}, client: { version: 1 } },
      }),
    ).rejects.toThrow();
    expect(invokePlugin).toHaveBeenCalledTimes(3);
    await channels[0]!.receive({
      type: 'test',
      payload: { poProtocolForward: { payload: { value: 1 }, client: metadata('origin') } },
    });
    expect(receiveChannel.mock.calls.at(-1)?.[2]).toEqual({ value: 1 });
    expect(receiveChannel.mock.calls.at(-1)?.[6]?.deviceId).toBe('origin');
    for (const listener of listeners)
      listener({
        kind: 'channel',
        sessionId: 's1',
        frameType: 'voice',
        payload: { owner: 'a' },
        deviceId: 'a',
      });
    await vi.waitFor(() => expect(channels[0]!.latest.value.voice).toEqual({ owner: 'a' }));
    expect(channels[1]!.latest.value.voice).toBeUndefined();
    for (const ref of [...hubs, ...channels]) ref.release();
  } finally {
    for (const client of clients) client.dispose();
    await protocol.close();
  }
});

it('measures visible projections across socket replacement without binding 50 MiB of paged history', async () => {
  const body = 'x'.repeat(1024 * 1024);
  const history = Array.from({ length: 50 }, (_, index) => ({
    id: String(index + 1),
    parentId: index ? String(index) : null,
    seq: index + 1,
    timestamp: index,
    type: 'message' as const,
    message: { role: 'user' as const, content: body, timestamp: index },
  }));
  const reader = {
    sessionId: 's1',
    laneName: 'main',
    lane: {
      findEntries: async (query: TranscriptEntryQuery) =>
        history
          .filter((row) => row.seq < (query.cursor?.seq ?? Infinity))
          .reverse()
          .slice(0, query.limit),
      readIdentities: async () => undefined,
    },
  };
  const listeners = new Set<(event: HeadlessHubEvent) => void>();
  const sample = vi.fn();
  const session = { ...threadHub().hub.session('s1')!, host: {} };
  const scopes = createHubApiScopes({
    sessions: new Map([['s1', session]]),
    selectedChannels: () => [
      {
        channel: { frameType: 'jobs', perConnection: true },
        source: { payloadFor: () => ({ count: history.length }) },
      },
      { channel: { frameType: 'computer_use_state' }, source: { payloadFor: () => ({ private: body }) } },
    ],
  } as unknown as HeadlessHubState);
  const hub = {
    ...threadHub().hub,
    channelFrames: scopes.channelFrames,
    channelFrameFor: scopes.channelFrameFor,
    onEvent(listener: (event: HeadlessHubEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub, onChannelSize: sample });
  const sizes: number[] = [];
  const client = createProtocolClient({
    openLink: async () => {
      const [down, up] = memoryLinkPair();
      protocol.accept({
        ...down,
        send(message) {
          sizes.push(message.byteLength);
          down.send(message);
        },
      });
      return up;
    },
  });
  try {
    await client.connect();
    sizes.length = 0;
    const ref = await client.get(PoChannelsContract, { sessionId: 's1' });
    expect(ref.latest.value).toEqual({ jobs: { count: 50 } });
    const first = sizes.at(-1)!;
    history.push({ ...history[49]!, id: '51', seq: 51, parentId: '50' });
    for (const listener of listeners)
      listener({ kind: 'channel', sessionId: 's1', frameType: 'jobs', payload: { private: body } });
    await vi.waitFor(() => expect(ref.latest.value.jobs).toEqual({ count: 51 }));
    const update = sizes.at(-1)!;
    client.disconnect();
    history.push({ ...history[50]!, id: '52', seq: 52, parentId: '51' });
    await client.connect();
    await vi.waitFor(() => expect(ref.latest.value.jobs).toEqual({ count: 52 }));
    const rebound = sizes.at(-1)!;
    expect(Math.max(...sizes)).toBeLessThan(512);
    expect(sample.mock.calls.map(([row]) => row)).toEqual(
      ['bind', 'update', 'bind'].map((stage) => ({
        connectionId: expect.any(String),
        stage,
        type: 'jobs',
        bytes: 12,
      })),
    );
    expect(sample.mock.calls[0]![0].connectionId).not.toBe(sample.mock.calls[2]![0].connectionId);
    expect(hub.disconnectChannels).toHaveBeenCalledWith(sample.mock.calls[0]![0].connectionId);
    console.info({ first, update, rebound });
    const latest = await readTranscriptPage(reader, { limit: 2 }, 0, context);
    const older = await readTranscriptPage(reader, { limit: 2, cursor: latest.olderCursor! }, 0, context);
    expect(older.entries[0]).toMatchObject({ id: '49', message: { content: body } });
  } finally {
    client.dispose();
    await protocol.close();
  }
});

it('isolates oversized channels on bind and update and accepts smaller replacements', async () => {
  const listeners = new Set<(event: HeadlessHubEvent) => void>();
  const bulk = '界'.repeat(3 * 1024 * 1024);
  const hub = {
    ...threadHub().hub,
    channelFrames: () => [
      { type: 'jobs', payload: bulk },
      { type: 'status', payload: 'ready' },
    ],
    onEvent(listener: (event: HeadlessHubEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HeadlessHub;
  const onNotice = vi.fn();
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub, onNotice });
  const client = createProtocolClient({
    openLink: async () => {
      const [down, up] = memoryLinkPair();
      protocol.accept(down);
      return up;
    },
  });
  const update = (payload: string) => {
    for (const listener of listeners) listener({ kind: 'channel', sessionId: 's1', frameType: 'jobs', payload });
  };
  try {
    await client.connect();
    const ref = await client.get(PoChannelsContract, { sessionId: 's1' });
    expect(ref.latest.value).toEqual({ status: 'ready' });
    expect(onNotice).toHaveBeenCalledWith(expect.stringContaining('"jobs" omitted'));
    update('small');
    await vi.waitFor(() => expect(ref.latest.value.jobs).toBe('small'));
    update(bulk);
    await vi.waitFor(() => expect(ref.latest.value).toEqual({ status: 'ready' }));
    update('back');
    await vi.waitFor(() => expect(ref.latest.value.jobs).toBe('back'));
    expect(onNotice).toHaveBeenCalledTimes(1);
  } finally {
    client.dispose();
    await protocol.close();
  }
});
it('keeps bulk channel rows out of small updates across delayed acknowledgements and reconnects', async () => {
  const listeners = new Set<(event: HeadlessHubEvent) => void>();
  const bulk = 'x'.repeat(128 * 1024);
  const rows = (progress: number) => [
    { id: 'a', bulk, progress },
    { id: 'b', bulk: '', progress },
  ];
  let payload = rows(0);
  const hub = {
    ...threadHub().hub,
    channelFrames: () => [{ type: 'jobs', payload }],
    onEvent(listener: (event: HeadlessHubEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
  const sizes: number[] = [];
  const clients = [0, 1].map(() =>
    createProtocolClient({
      openLink: async () => {
        const [down, up] = memoryLinkPair();
        protocol.accept({
          ...down,
          send(message) {
            sizes.push(message.byteLength);
            down.send(message);
          },
        });
        return up;
      },
    }),
  );
  try {
    await Promise.all(clients.map((client) => client.connect()));
    const refs = await Promise.all(clients.map((client) => client.get(PoChannelsContract, { sessionId: 's1' })));
    sizes.length = 0;
    // The window fills before the in-memory links deliver any ACKs, folding updates 3 and 4.
    for (let progress = 1; progress <= 4; progress++) {
      payload = rows(progress);
      for (const listener of listeners) listener({ kind: 'channel', sessionId: 's1', frameType: 'jobs', payload });
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (const ref of refs) expect(ref.latest.value.jobs).toEqual(payload);
    expect(sizes).toHaveLength(6);
    expect(Math.max(...sizes)).toBeLessThan(512);
    for (const client of clients) client.disconnect();
    payload = rows(5);
    await Promise.all(clients.map((client) => client.connect()));
    await new Promise<void>((resolve) => setImmediate(resolve));
    for (const ref of refs) expect(ref.latest.value.jobs).toEqual(payload);
  } finally {
    for (const client of clients) client.dispose();
    await protocol.close();
  }
});

it('projects only live, jointly authorized network endpoints and drops pending signals on revocation', async () => {
  const rows = ['source', 'target', 'hidden'].map((id) => ({ id, name: id, cwd: '/repo', createdAt: 0 }));
  const listeners = new Map<string, (payload: unknown) => void>();
  const hub = {
    ...threadHub().hub,
    snapshot: () => rows,
    session: (id: string) => rows.find((row) => row.id === id),
    directEvents: {
      subscribe(type: string, id: string, receive: (payload: unknown) => void) {
        expect(type).toBe('po/network-delivery');
        listeners.set(id, receive);
        return () => listeners.delete(id);
      },
    },
  } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
  const visible = new Set(['source', 'target']);
  const client = createProtocolClient({
    openLink: async () => linkTo(protocol, undefined, { authorizeSession: (id) => visible.has(id) }),
  });
  try {
    await client.connect();
    const ref = client.hold(PoHubContract, {});
    await ref.ready;
    expect(listeners.has('hidden')).toBe(false);
    const deliver = listeners.get('target')!;
    for (const invalid of ['hidden', 'target', 'missing', { from: 'source', text: 'secret' }]) deliver(invalid);
    visible.delete('target');
    deliver('source');
    visible.add('target');
    deliver('source');
    await vi.waitFor(() =>
      expect(ref.pending.value).toEqual([
        { id: expect.any(String), sessionId: 'target', frame: { type: 'po/network-delivery', from: 'source' } },
      ]),
    );
    visible.delete('source');
    protocol.reauthorize();
    await vi.waitFor(() => expect(ref.pending.value).toEqual([]));
    expect(listeners.has('source')).toBe(false);
  } finally {
    client.dispose();
    await protocol.close();
  }
  expect(listeners.size).toBe(0);
});

it('sends each hub notice once instead of resending the whole pending list', async () => {
  const listeners = new Set<(event: HeadlessHubEvent) => void>();
  const session = { id: 's1', name: 'Session', cwd: '/repo', createdAt: 0 };
  const hub = {
    snapshot: () => [],
    workspaces: () => [],
    onEvent: (listener: (event: HeadlessHubEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    session: (id: string) => (id === session.id ? session : undefined),
    channelFrames: () => [],
    disconnectChannels: () => undefined,
  } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });

  const sent: number[] = [];
  // Two text links back to back, delivered a microtask later like a socket.
  const client = createTextLink({
    send: (text) => queueMicrotask(() => server.deliver(text)),
    close: () => server.ended('closed'),
  });
  const server = createTextLink({
    send: (text) => {
      sent.push(text.length);
      queueMicrotask(() => client.deliver(text));
    },
    close: () => client.ended('closed'),
  });
  protocol.accept(server.link);
  const protocolClient = createProtocolClient({ openLink: async () => client.link });
  await protocolClient.connect();
  const hubRef = protocolClient.hold(PoHubContract, {});
  await hubRef.ready;

  const emit = (index: number) => {
    for (const listener of listeners)
      listener({ kind: 'frame', sessionId: session.id, frame: { type: 'note', index, text: 'x'.repeat(FRAME_BYTES) } });
  };
  for (let index = 0; index < 100; index += 1) emit(index);
  await vi.waitFor(() => expect(hubRef.pending.value?.at(-1)?.frame).toMatchObject({ index: 99 }));
  sent.length = 0;
  emit(100);
  await vi.waitFor(() => expect(hubRef.pending.value?.at(-1)?.frame).toMatchObject({ index: 100 }));

  expect(hubRef.pending.value).toHaveLength(64);
  expect(Math.max(...sent)).toBeLessThan(FRAME_BYTES * 4);

  const ref = { kind: 'idle-feedback', id: 'epoch-1' };
  const notice = (kind: string, id: string) => ({
    type: 'entry_appended',
    entry: {
      type: 'custom',
      id: `${kind}:${id}`,
      customType: 'po-notification',
      data: {
        version: 1,
        title: 'Question',
        subtitle: '',
        body: 'Which?',
        level: 'info',
        attention: true,
        ref: { kind, id },
      },
    },
  });
  const stale = notice(ref.kind, ref.id);
  const other = notice(ref.kind, 'epoch-2');
  const explicit = notice('feedback', ref.id);
  const publish = (frame: typeof stale | { type: string; ref: typeof ref }) => {
    for (const listener of listeners) listener({ kind: 'frame', sessionId: session.id, frame });
  };
  publish(stale);
  publish(other);
  publish(explicit);
  await vi.waitFor(() =>
    expect(hubRef.pending.value?.slice(-3).map(({ frame }) => frame)).toEqual([stale, other, explicit]),
  );
  const invalidation = { type: 'idle_notice_invalidated', ref };
  publish(invalidation);
  await vi.waitFor(() =>
    expect(hubRef.pending.value?.slice(-3).map(({ frame }) => frame)).toEqual([other, explicit, invalidation]),
  );
  expect(hubRef.pending.value?.map(({ frame }) => frame)).not.toContainEqual(stale);

  hubRef.release();
  protocolClient.dispose();
  await protocol.close();
});

it('keeps workspace instructions off hub hydration and updates without changing the producer record', async () => {
  const workspace = { id: 'w', root: '/repo', name: 'Review', instructions: 'Review carefully.' };
  let changed!: (event: HeadlessHubEvent) => void;
  const hub = {
    ...threadHub().hub,
    workspaces: () => [workspace],
    onEvent: (listener: typeof changed) => {
      changed = listener;
      return () => undefined;
    },
  } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
  const client = createProtocolClient({ openLink: async () => linkTo(protocol) });
  try {
    await client.connect();
    const ref = client.hold(PoHubContract, {});
    await ref.ready;
    expect(ref.workspaces.value).toEqual({ w: { id: 'w', root: '/repo', name: 'Review', available: true } });

    workspace.name = 'Updated';
    workspace.instructions = 'Updated instructions.';
    changed({ kind: 'workspace_upsert', workspace });
    await vi.waitFor(() =>
      expect(ref.workspaces.value).toEqual({ w: { id: 'w', root: '/repo', name: 'Updated', available: true } }),
    );
    expect(hub.workspaces()[0]?.instructions).toBe('Updated instructions.');
    ref.release();
  } finally {
    client.dispose();
    await protocol.close();
  }
});

it('publishes and clears approval counts for dormant sessions without mounting them', async () => {
  let count: number | undefined = 2;
  let changed!: (event: HeadlessHubEvent) => void;
  const hub = {
    snapshot: () => [],
    workspaces: () => [{ id: 'w', root: '/repo' }],
    session: () => undefined,
    sessionPendingApprovalCount: () => count,
    onEvent: (listener: typeof changed) => {
      changed = listener;
      return () => undefined;
    },
    channelFrames: () => [],
    disconnectChannels: () => undefined,
  } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({
    protocol: poProtocol,
    hub,
    dormantSessions: () => [
      {
        sessionId: 'sleeping',
        workspaceId: 'w',
        cwd: '/repo',
        name: 'Sleeping',
        createdAt: '2026-10-25T00:00:00.000Z',
      },
    ],
  });
  const client = createProtocolClient({ openLink: async () => linkTo(protocol) });
  try {
    await client.connect();
    const ref = client.hold(PoHubContract, {});
    await ref.ready;
    await vi.waitFor(() =>
      expect(ref.sessions.value?.sleeping).toMatchObject({ dormant: true, pendingApprovalCount: 2 }),
    );
    count = undefined;
    changed({ kind: 'dormant_changed', sessionId: 'sleeping' });
    await vi.waitFor(() => expect(ref.sessions.value?.sleeping?.pendingApprovalCount).toBeUndefined());
    ref.release();
  } finally {
    client.dispose();
    await protocol.close();
  }
});

it('refuses a client built against another po.hub contract as an update the client needs', async () => {
  const { hub } = threadHub();
  const server = createHeadlessProtocol({ protocol: poProtocol, hub: hub as unknown as HeadlessHub });
  const client = createProtocolClient({ openLink: async () => linkTo(server) });
  await client.connect();
  const ChangedHub = definePoContract('po.hub', {
    ...PoHubContract.spec,
    state: { ...PoHubContract.spec.state, extra: Type.String() },
  });
  const ref = client.hold(ChangedHub, {});

  const error = await ref.ready.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(isUpdateRequired(error)).toBe(true);
  ref.release();
  client.dispose();
  await server.close();
});

it('stops reconnecting once a held object reports the contract changed', async () => {
  const { hub } = threadHub();
  const server = createHeadlessProtocol({ protocol: poProtocol, hub: hub as unknown as HeadlessHub });
  const client = createProtocolClient({ openLink: async () => linkTo(server) });
  const states: string[] = [];
  client.onConnectionStateChange(({ state }) => states.push(state));
  await client.connect();

  client.reportError(new PoProtocolError({ code: UPDATE_REQUIRED, message: 'po.hub changed' }));
  client.reportError(new PoProtocolError({ code: UPDATE_REQUIRED, message: 'po.hub changed again' }));
  client.reportError(new PoProtocolError({ code: 'gone', message: 'the session left' }));

  await vi.waitFor(() => expect(states).toEqual(['connected', 'update_required', 'disconnected']));
  expect(client.connected).toBe(false);
  await expect(client.connect()).rejects.toSatisfy(isUpdateRequired);
  client.dispose();
  await server.close();
});

it('brings a held thread reference back to live after the server process restarts, without holding it again', async () => {
  const { hub } = threadHub();
  const crashed = createHeadlessProtocol({ protocol: poProtocol, hub: hub as unknown as HeadlessHub });
  let server = crashed;
  let drop = (): void => undefined;
  const client = createProtocolClient({
    openLink: async () =>
      linkTo(server, (end) => {
        drop = end;
      }),
  });
  await client.connect();
  const ref = client.hold(PoThreadContract, { sessionId: 's1', threadId: 't1' });
  await ref.ready;
  const statuses: string[] = [];
  ref.onStatus((status) => statuses.push(status));

  drop();
  await vi.waitFor(() => expect(client.connected).toBe(false));
  server = createHeadlessProtocol({ protocol: poProtocol, hub: hub as unknown as HeadlessHub });
  await client.connect();

  await vi.waitFor(() => expect(statuses.at(-1)).toBe('live'));
  expect(statuses).not.toContain('gone');
  expect(ref.frame.value).toMatchObject({ type: 'transcript_state', state: { phase: 'turn' } });
  ref.release();
  client.dispose();
  await server.close();
  await crashed.close();
});

it('stops the shared thread tail only on final release while both connections stay open', async () => {
  const { hub, state, stop } = threadHub();
  const releaseHold = vi.fn();
  const server = createHeadlessProtocol({
    protocol: poProtocol,
    hub: { ...hub, acquireSessionHold: () => releaseHold } as unknown as HeadlessHub,
  });
  const clients = [1, 2].map(() => createProtocolClient({ openLink: async () => linkTo(server) }));
  await Promise.all(clients.map((client) => client.connect()));
  const refs = clients.map((client) => client.hold(PoThreadContract, { sessionId: 's1', threadId: 't1' }));
  await Promise.all(refs.map((ref) => ref.ready));
  expect(state.subscribe).toHaveBeenCalledOnce();

  vi.useFakeTimers();
  refs[0]!.release();
  await vi.advanceTimersByTimeAsync(0);
  expect(releaseHold).toHaveBeenCalledOnce();
  expect(stop).not.toHaveBeenCalled();
  refs[1]!.release();
  await vi.advanceTimersByTimeAsync(0);
  expect(releaseHold).toHaveBeenCalledTimes(2);
  expect(stop).toHaveBeenCalledOnce();

  vi.useRealTimers();
  for (const client of clients) client.dispose();
  await server.close();
});

it('releases channel and thread subscriptions when the socket drops', async () => {
  const { hub, state, stop } = threadHub();
  const release = vi.fn();
  const acquireSessionHold = vi.fn(() => release);
  const server = createHeadlessProtocol({
    protocol: poProtocol,
    hub: { ...hub, acquireSessionHold } as unknown as HeadlessHub,
  });
  const client = createProtocolClient({ openLink: async () => linkTo(server) });
  await client.connect();
  const ref = client.hold(PoThreadContract, { sessionId: 's1', threadId: 't1' });
  await ref.ready;
  expect(state.subscribe).toHaveBeenCalledOnce();

  vi.useFakeTimers();
  client.disconnect();
  await vi.advanceTimersByTimeAsync(0);
  expect(acquireSessionHold).toHaveBeenCalledWith('s1', 'viewer');
  expect(release).toHaveBeenCalledOnce();
  expect(hub.disconnectChannels).toHaveBeenCalledOnce();
  expect(stop).toHaveBeenCalledOnce();

  vi.useRealTimers();
  client.dispose();
  await server.close();
});

it('pushes revision topics over the wire, scoped to the connection mount', async () => {
  const listeners = new Set<(event: HeadlessHubEvent) => void>();
  const revisions: Record<string, number> = { 'host:remote': 5, 'workspace:w1:calendar': 7, 'workspace:w2:home': 9 };
  const hub = {
    ...threadHub().hub,
    onEvent: (listener: (event: HeadlessHubEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    revisions: () => ({ ...revisions }),
  } as unknown as HeadlessHub;
  const server = createHeadlessProtocol({ protocol: poProtocol, hub });
  const client = createProtocolClient({
    openLink: async () => linkTo(server, undefined, { mount: { scope: 'workspace', workspaceId: 'w1' } }),
  });
  await client.connect();
  // The wire keeps the pre-rename 'global:' spelling for host topics until Phase 10.
  const ref = client.hold(PoHubRevisionsContract, {});
  await ref.ready;
  // Another workspace's topics never reach this mount.
  expect(ref.revisions.value).toEqual({ 'host:remote': 5, 'workspace:w1:calendar': 7 });

  revisions['workspace:w1:calendar'] = 8;
  for (const listener of listeners) listener({ kind: 'revisions' });
  await vi.waitFor(() => expect(ref.revisions.value?.['workspace:w1:calendar']).toBe(8));

  ref.release();
  client.dispose();
  await server.close();
});

it('answers a legacy pre-1.5.1 hello with its protocol-version bye so old clients report update required', () => {
  const sent: string[] = [];
  const port = createTextLink({ send: (text) => sent.push(text), close: () => {} });
  let closed = false;
  port.link.onClose(() => (closed = true));

  port.deliver('{"t":"hello","protocol":4,"name":"old","kind":"client","codeVersion":1,"acks":true}');

  expect(sent).toEqual(['{"t":"bye","reason":"protocol-version 1"}']);
  expect(closed).toBe(true);
});

it('holds a server greeting so a pre-1.5.1 client hears only the update reply', () => {
  const sent: string[] = [];
  const port = createTextLink({ send: (text) => sent.push(text), close: () => {} }, { waitForPeer: true });
  port.link.send(new TextEncoder().encode('["h",1,"server",256]'));
  expect(sent).toEqual([]);

  port.deliver('{"t":"hello","protocol":4,"name":"old","kind":"client","codeVersion":1,"acks":true}');

  expect(sent).toEqual(['{"t":"bye","reason":"protocol-version 1"}']);
});

it('sends a held server greeting before handing on the first message of a current client', () => {
  const order: string[] = [];
  const port = createTextLink({ send: (text) => order.push(`sent ${text}`), close: () => {} }, { waitForPeer: true });
  port.link.onMessage((message) => order.push(`heard ${new TextDecoder().decode(message)}`));
  port.link.send(new TextEncoder().encode('["h",1,"server",256]'));

  port.deliver('["h",1,"client",256]');
  port.link.send(new TextEncoder().encode('["a"]'));

  expect(order).toEqual(['sent ["h",1,"server",256]', 'heard ["h",1,"client",256]', 'sent ["a"]']);
});

it('logs a failing live value listener and still delivers later values to it', async () => {
  const logged = vi.fn();
  const seen: number[] = [];
  const deliver = foldDeliveries((value: number) => {
    seen.push(value);
    if (value === 1) throw new Error('sync');
    return value === 2 ? Promise.reject(new Error('async')) : undefined;
  }, logged);

  deliver(1);
  deliver(2);
  await vi.waitFor(() => expect(logged).toHaveBeenCalledTimes(2));
  deliver(3);

  expect(seen).toEqual([1, 2, 3]);
  expect(logged.mock.calls.map(([error]) => (error as Error).message)).toEqual(['sync', 'async']);
});

it('lets a Cloud chat connection make the reads a client sends on attach, but no other write', () => {
  for (const read of ['getState', 'getSessionStats', 'getCommands', 'getAvailableModels'])
    expect(CLOUD_CHAT_METHODS.has(read)).toBe(true);
  for (const write of [
    'setModel',
    'setThinking',
    'compact',
    'setName',
    'rewind',
    'extensionUiResponse',
    'removeQueued',
  ])
    expect(CLOUD_CHAT_METHODS.has(write)).toBe(false);
});

it('keeps a Cloud chat connection off generic calls, channels, threads and revisions', async () => {
  const invokePlugin = vi.fn<HeadlessHub['invokePlugin']>(async () => ({ ok: true }));
  const receiveChannel = vi.fn<HeadlessHub['receiveChannel']>();
  const hub = { ...threadHub().hub, invokePlugin, receiveChannel } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
  const client = createProtocolClient({
    openLink: async () =>
      linkTo(protocol, undefined, {
        mount: { scope: 'session', workspaceId: 'w1', sessionId: 's1' },
        cloudChat: true,
      }),
  });
  try {
    await client.connect();
    const hubRef = client.hold(PoHubContract, {});
    await hubRef.ready;
    const call = { mount: { scope: 'host' as const }, service: 's', method: 'm', input: {} };
    await expect(hubRef.invoke(call)).rejects.toThrow('may not make that call');
    await expect(hubRef.readHome({} as never)).rejects.toThrow('may not make that call');
    for (const ref of [
      client.hold(PoChannelsContract, { sessionId: 's1' }),
      client.hold(PoChannelsSelectContract, { sessionId: 's1', types: ['browse_activity'] }),
      client.hold(PoThreadContract, { sessionId: 's1', threadId: 't1' }),
      client.hold(PoHubRevisionsContract, {}),
    ])
      await expect(ref.ready).rejects.toThrow();
    expect(invokePlugin).not.toHaveBeenCalled();
    expect(receiveChannel).not.toHaveBeenCalled();
  } finally {
    client.dispose();
    await protocol.close();
  }
});

it('still serves a normal session connection its generic calls', async () => {
  const invokePlugin = vi.fn<HeadlessHub['invokePlugin']>(async () => ({ ok: true }));
  const hub = { ...threadHub().hub, invokePlugin } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
  const client = createProtocolClient({ openLink: async () => linkTo(protocol) });
  try {
    await client.connect();
    const hubRef = client.hold(PoHubContract, {});
    await hubRef.ready;
    await hubRef.invoke({ mount: { scope: 'host' }, service: 's', method: 'm', input: {} });
    expect(invokePlugin).toHaveBeenCalledOnce();
  } finally {
    client.dispose();
    await protocol.close();
  }
});

it('projects only authorized lifecycle rows within nested mounts, sanitizes reasons, and rechecks revocation', async () => {
  const lifecycle = createPoSessionLifecycle();
  const rows = [
    { id: 's1', workspaceId: 'w1' },
    { id: 'hidden', workspaceId: 'w1' },
    { id: 'other', workspaceId: 'w2' },
  ];
  const dormant = ['sleeping', 'hiddenSleep'].map((sessionId) => ({
    sessionId,
    workspaceId: 'w1',
    name: sessionId,
    cwd: '/repo',
    createdAt: 'now',
  }));
  for (const row of rows) lifecycle.begin(row.id, 'create');
  for (const row of dormant) lifecycle.rememberDormant(row.sessionId);
  lifecycle.begin('unlisted', 'create');
  const hub = {
    ...threadHub().hub,
    lifecycle,
    snapshot: () => rows,
    session: (id: string) => rows.find((row) => row.id === id),
    workspaces: () => [{ id: 'w1' }, { id: 'w2' }],
  } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub, dormantSessions: () => dormant });
  let allowed = true;
  const clients = [
    parsePoSocketPath('/api/ws')!,
    parsePoSocketPath('/api/workspaces/w1/ws')!,
    parsePoSocketPath('/api/workspaces/w1/sessions/s1/ws')!,
  ].map((mount) =>
    createProtocolClient({
      openLink: async () =>
        linkTo(protocol, undefined, {
          mount,
          authorizeSession: (id) => allowed && !id.startsWith('hidden'),
        }),
    }),
  );
  try {
    await Promise.all(clients.map((client) => client.connect()));
    const refs = await Promise.all(clients.map((client) => client.get(PoHubLifecycleContract, {})));
    expect(Object.keys(refs[0]!.sessions.value).sort()).toEqual(['other', 's1', 'sleeping']);
    expect(Object.keys(refs[1]!.sessions.value).sort()).toEqual(['s1', 'sleeping']);
    expect(Object.keys(refs[2]!.sessions.value)).toEqual(['s1']);
    const attempt = lifecycle.snapshot('s1')!.attemptId;
    lifecycle.transition('s1', attempt, 'failed', 'secret provider text');
    await vi.waitFor(() => expect(refs[0]!.sessions.value.s1?.state).toBe('failed'));
    expect(refs[0]!.sessions.value.s1).not.toHaveProperty('reason');
    lifecycle.begin('s1', 'retry');
    lifecycle.transition('s1', lifecycle.snapshot('s1')!.attemptId, 'waiting_provider', 'provider_not_ready');
    await vi.waitFor(() => expect(refs[0]!.sessions.value.s1?.reason).toBe('provider_not_ready'));
    allowed = false;
    protocol.reauthorize();
    await vi.waitFor(() => {
      expect(clients.map((client) => client.connected)).toEqual([true, true, false]);
      expect(refs[0]!.sessions.value).toEqual({});
      expect(refs[1]!.sessions.value).toEqual({});
    });
  } finally {
    for (const client of clients) client.dispose();
    await protocol.close();
  }
});

it('does not recompute lifecycle rows for streamed frames and channel payloads', async () => {
  const lifecycle = createPoSessionLifecycle();
  lifecycle.rememberDormant('sleeping');
  const listeners = new Set<(event: HeadlessHubEvent) => void>();
  const dormantSessions = vi.fn(() => [
    { sessionId: 'sleeping', workspaceId: 'w1', name: 'sleeping', cwd: '/repo', createdAt: 'now' },
  ]);
  const hub = {
    ...threadHub().hub,
    lifecycle,
    workspaces: () => [{ id: 'w1' }],
    onEvent: (listener: (event: HeadlessHubEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub, dormantSessions });
  const client = createProtocolClient({ openLink: async () => linkTo(protocol) });
  try {
    await client.connect();
    const ref = await client.get(PoHubLifecycleContract, {});
    expect(Object.keys(ref.sessions.value)).toEqual(['sleeping']);
    dormantSessions.mockClear();
    for (const listener of listeners) {
      listener({ kind: 'frame', sessionId: 's1', frame: { type: 'note' } });
      listener({ kind: 'channel', sessionId: 's1', frameType: 'tasks', payload: {} } as HeadlessHubEvent);
    }
    expect(dormantSessions).not.toHaveBeenCalled();
    for (const listener of listeners) listener({ kind: 'dormant_changed', sessionId: 'sleeping' });
    expect(dormantSessions).toHaveBeenCalled();
  } finally {
    client.dispose();
    await protocol.close();
  }
});
it('leaves the hub usable against an older server that has no lifecycle contract', async () => {
  const server = createProtocolServer<{}>({ name: 'older' });
  server.serve(PoHubContract, () => ({
    sessions: createLiveValue({}),
    workspaces: createLiveValue({}),
    pending: createLiveValue([]),
    compositions: createLiveValue({}),
    readHome: async () => ({ version: 1, sources: [], items: [] }) as never,
    invoke: async () => null,
    ackNotice: async () => undefined,
  }));
  const client = createProtocolClient({
    openLink: async () => {
      const [clientEnd, serverEnd] = memoryLinkPair();
      server.accept(serverEnd, {});
      return clientEnd;
    },
  });
  try {
    await client.connect();
    const optional = client.hold(PoHubLifecycleContract, {});
    const base = await client.get(PoHubContract, {});
    expect(base.sessions.value).toEqual({});
    expect(client.updateRequired).toBe(false);
    expect(optional.status).not.toBe('live');
    optional.release();
  } finally {
    client.dispose();
    await server.close();
  }
});

it('omits uiEntry from session nativeComposition projections on the hub WS contract', async () => {
  const session = {
    id: 's1',
    workspaceId: 'w1',
    name: 'Session',
    cwd: '/repo',
    createdAt: 0,
    nativeComposition: {
      id: 'pub-1',
      revision: 2,
      scope: { scope: 'session', workspaceId: 'w1', sessionId: 's1' },
      plugins: ['tasks'],
      manifestUrl: '/api/native-plugins/pub-1/2/manifest.json',
      rawAssetBaseUrl: '/api/native-plugins/pub-1/2/assets',
      pluginEntries: [['tasks', 'plugins/tasks.cjs']],
      uiEntry: 'ui/host-ui.cjs',
    },
  };
  const hub = {
    snapshot: () => [session],
    workspaces: () => [{ id: 'w1' }],
    onEvent: () => () => undefined,
    session: (id: string) => (id === 's1' ? session : undefined),
    channelFrames: () => [],
    disconnectChannels: vi.fn(),
  } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
  const client = createProtocolClient({ openLink: async () => linkTo(protocol) });
  try {
    await client.connect();
    const ref = await client.get(PoHubContract, {});
    const view = ref.sessions.value['s1'];
    expect(view?.nativeComposition).toBeDefined();
    expect(view?.nativeComposition).not.toHaveProperty('uiEntry');
    expect(view?.nativeComposition?.pluginEntries).toEqual([['tasks', 'plugins/tasks.cjs']]);
    expect(view?.nativeComposition?.plugins).toEqual(['tasks']);
  } finally {
    client.dispose();
    await protocol.close();
  }
});

it('caches authoritative hub rows across all four contracts, skips unchanged upserts, and preserves present() overlays', async () => {
  const lifecycle = createPoSessionLifecycle();
  lifecycle.begin('s1', 'create');
  const listeners = new Set<(event: HeadlessHubEvent) => void>();
  const baseSession = {
    id: 's1',
    workspaceId: 'w1',
    name: 'Session 1',
    cwd: '/repo',
    createdAt: 10,
    updatedAt: 10,
    phase: 'idle' as const,
    phaseSince: 10,
    bot: { enabled: true },
    botRevision: 1,
  };
  let presentedSession = {
    ...baseSession,
    pendingApprovalCount: 2,
    pendingAsks: { review: 1 },
    identity: { personaName: 'Mira', position: { id: 'p1', title: 'Director of Sales' } },
    activity: { label: 'Thinking', attention: true, since: 20 },
  };
  const hub = {
    ...threadHub().hub,
    lifecycle,
    snapshot: () => [presentedSession],
    session: (id: string) => (id === 's1' ? presentedSession : undefined),
    workspaces: () => [{ id: 'w1', root: '/repo' }],
    onEvent: (listener: (event: HeadlessHubEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
  const client = createProtocolClient({ openLink: async () => linkTo(protocol) });
  try {
    await client.connect();
    const [hubRef, lifecycleRef, accessRef, assistantRef] = await Promise.all([
      client.get(PoHubContract, {}),
      client.get(PoHubLifecycleContract, {}),
      client.get(PoHubAccessContract, {}),
      client.get(PoHubAssistantSettingsContract, {}),
    ]);
    await vi.waitFor(() => expect(hubRef.sessions.value['s1']?.name).toBe('Session 1'));
    const hubUpdates = vi.fn();
    const lifecycleUpdates = vi.fn();
    const accessUpdates = vi.fn();
    const assistantUpdates = vi.fn();
    const stopHub = hubRef.sessions.subscribe(hubUpdates);
    const stopLifecycle = lifecycleRef.sessions.subscribe(lifecycleUpdates);
    const stopAccess = accessRef.interact.subscribe(accessUpdates);
    const stopAssistant = assistantRef.settings.subscribe(assistantUpdates);
    hubUpdates.mockClear();
    lifecycleUpdates.mockClear();
    accessUpdates.mockClear();
    assistantUpdates.mockClear();

    // Emit an upsert with raw event.session (lacking present() overlays): authoritative hub.session(id) is unchanged.
    for (const listener of listeners) {
      listener({ kind: 'upsert', session: { ...baseSession } } as unknown as HeadlessHubEvent);
    }
    await new Promise<void>((resolve) => setTimeout(() => resolve(), 25));
    expect(hubUpdates).not.toHaveBeenCalled();
    expect(lifecycleUpdates).not.toHaveBeenCalled();
    expect(accessUpdates).not.toHaveBeenCalled();
    expect(assistantUpdates).not.toHaveBeenCalled();
    expect(hubRef.sessions.value['s1']?.pendingApprovalCount).toBe(2);
    // These ride outside the pinned po.hub@1 shape, so they must survive the wire without changing the fingerprint.
    expect(hubRef.sessions.value['s1']).toMatchObject({
      identity: { personaName: 'Mira', position: { id: 'p1', title: 'Director of Sales' } },
      pendingAsks: { review: 1 },
    });
    expect(hubRef.sessions.value['s1']?.activity).toEqual({ label: 'Thinking', attention: true, since: 20 });

    // Real authoritative change updates only PoHubContract while keeping overlays intact.
    presentedSession = { ...presentedSession, name: 'Renamed' };
    for (const listener of listeners) {
      listener({ kind: 'upsert', session: { ...baseSession, name: 'Renamed' } } as unknown as HeadlessHubEvent);
    }
    await vi.waitFor(() => expect(hubRef.sessions.value['s1']?.name).toBe('Renamed'));
    expect(hubRef.sessions.value['s1']?.pendingApprovalCount).toBe(2);
    expect(hubRef.sessions.value['s1']?.activity).toEqual({ label: 'Thinking', attention: true, since: 20 });
    expect(lifecycleUpdates).not.toHaveBeenCalled();
    expect(accessUpdates).not.toHaveBeenCalled();
    expect(assistantUpdates).not.toHaveBeenCalled();

    stopHub();
    stopLifecycle();
    stopAccess();
    stopAssistant();
  } finally {
    client.dispose();
    await protocol.close();
  }
});

it('filters po.channels.select@1 to requested types, tracks viewer interest, and rejects out-of-selection sends', async () => {
  const listeners = new Set<(event: HeadlessHubEvent) => void>();
  const releases = new Map<string, ReturnType<typeof vi.fn>>();
  const acquireChannelInterest = vi.fn((sessionId: string, types?: readonly string[]) => {
    const key = `${sessionId}:${types ? types.join(',') : '*'}`;
    const release = vi.fn();
    releases.set(key, release);
    return release;
  });
  const receiveChannel = vi.fn<HeadlessHub['receiveChannel']>();
  const allFrames = [
    { type: 'browse_activity', payload: { url: 'https://example.com' } },
    { type: 'ios_activity', payload: { simulator: 'booted' } },
    { type: 'other_channel', payload: { ok: true } },
  ];
  const hub = {
    ...threadHub().hub,
    session: (id: string) => (id === 's1' ? { id: 's1', host: 'headless', workspaceId: 'w1' } : undefined),
    snapshot: () => [{ id: 's1', host: 'headless', workspaceId: 'w1' }],
    acquireChannelInterest,
    channelFrames: (_sessionId: string, _conn?: unknown, allowedTypes?: ReadonlySet<string>) =>
      allowedTypes ? allFrames.filter((frame) => allowedTypes.has(frame.type)) : allFrames,
    receiveChannel,
    onEvent: (listener: (event: HeadlessHubEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
  const client = createProtocolClient({ openLink: async () => linkTo(protocol) });
  try {
    await client.connect();
    const ref = client.hold(PoChannelsSelectContract, { sessionId: 's1', types: ['browse_activity'] });
    await ref.ready;
    await vi.waitFor(() => expect(ref.latest.value).toEqual({ browse_activity: { url: 'https://example.com' } }));
    expect(acquireChannelInterest).toHaveBeenCalledWith('s1', ['browse_activity']);

    // Unselected channel events are filtered out; selected events pass through.
    for (const listener of listeners) {
      listener({
        kind: 'channel',
        sessionId: 's1',
        frameType: 'ios_activity',
        payload: { simulator: 'updated' },
      } as HeadlessHubEvent);
      listener({
        kind: 'channel',
        sessionId: 's1',
        frameType: 'browse_activity',
        payload: { url: 'https://po.dev' },
      } as HeadlessHubEvent);
    }
    await vi.waitFor(() => expect(ref.latest.value).toEqual({ browse_activity: { url: 'https://po.dev' } }));

    await expect(ref.receive({ type: 'ios_activity', payload: {} })).rejects.toThrow('outside this selection');
    await ref.receive({ type: 'browse_activity', payload: { ping: true } });
    expect(receiveChannel).toHaveBeenCalledTimes(1);

    ref.release();
    await vi.waitFor(() => expect(releases.get('s1:browse_activity')).toHaveBeenCalledOnce());
  } finally {
    client.dispose();
    await protocol.close();
  }
});

function collaborationRoute() {
  const session = { id: 's1', workspaceId: 'w1', host: { runtime: {} } };
  const hub = {
    ...threadHub().hub,
    session: (id: string) => (id === session.id ? session : undefined),
  } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
  const grants = { current: true, read: true, interact: true, own: false, host: false };
  const lookupReceipt = vi.fn(async () => ({ status: 'not_seen' as const }));
  const ack = vi.fn(async () => ({ ok: true as const }));
  const access: Partial<ConnectionAccess> = {
    humanActor: { kind: 'member', issuer: 'org', subject: 'ada' },
    mount: { scope: 'session', workspaceId: 'w1', sessionId: 's1' },
    current: () => grants.current,
    authorizeSession: () => grants.read,
    authorizeInteract: () => grants.interact,
    authorizeSessionOwner: async () => grants.own,
    authorizeHostOwner: async () => grants.host,
    collaboration: {
      room: {
        setAssistantParticipation: async ({ state, expectedRevision }) => ({ state, revision: expectedRevision + 1 }),
        readPeopleJournalPage: async () => ({ events: [] }),
        lookupMessageWindow: vi.fn(),
        decideApproval: ack,
        updateReadWatermark: ack,
        ackMention: ack,
        heartbeatPresenceLease: vi.fn(),
      },
      delivery: {
        postHumanMessage: vi.fn(),
        submitArbitrated: vi.fn(),
        mutateQueued: ack,
        abortScoped: ack,
        shareHumanMessageWithAssistant: vi.fn(),
        lookupReceipt,
      },
      consult: { consultProfileOnce: vi.fn(), cancelConsult: vi.fn(), lookupConsultReceipt: lookupReceipt },
    },
  };
  const client = createProtocolClient({ openLink: async () => linkTo(protocol, undefined, access) });
  return {
    access,
    client,
    session,
    grants,
    lookupReceipt,
    ack,
    close: async () => {
      client.dispose();
      await protocol.close();
    },
  };
}

const receiptKey = { clientRequestId: '00000000-0000-7000-8000-000000000001', expiresAt: 1000 };
const sessionParams = { sessionId: 's1' };

it.each([true, false])('separates session and host authority on held sidecars (linked: %s)', async (linked) => {
  const route = collaborationRoute();
  if (linked) Object.assign(route.access, { cloudChat: true });
  try {
    await route.client.connect();
    if (linked) await expect(route.client.get(PoSessionCollaborationDataContract, sessionParams)).rejects.toThrow();
    const room = await route.client.get(PoSessionCollaborationContract, sessionParams);
    const delivery = await route.client.get(PoSessionCollaborationDeliveryContract, sessionParams);
    const consult = await route.client.get(PoSessionConsultContract, sessionParams);
    if (linked)
      await expect(route.client.get(PoSessionDeliveryContract, sessionParams)).rejects.toMatchObject({
        code: 'not_found',
      });
    for (const own of [false, true])
      for (const host of [false, true]) {
        Object.assign(route.grants, { own, host });
        await expect(delivery.lookupReceipt(receiptKey)).resolves.toEqual({ status: 'not_seen' });
        await expect(consult.lookupConsultReceipt(receiptKey)).resolves.toEqual({ status: 'not_seen' });
        expect(route.lookupReceipt).toHaveBeenLastCalledWith(
          receiptKey,
          expect.objectContaining({
            principal: { sessionId: 's1', humanActor: route.access.humanActor, canOwnSession: own, canHostOwner: host },
          }),
        );
        const toggle = room.setAssistantParticipation({ state: 'off', expectedRevision: 1 });
        if (own) await expect(toggle).resolves.toEqual({ state: 'off', revision: 2 });
        else await expect(toggle).rejects.toMatchObject({ code: 'forbidden' });
        if (own) await expect(delivery.abortScoped({ scope: 'all' })).resolves.toEqual({ ok: true });
        else await expect(delivery.abortScoped({ scope: 'all' })).rejects.toMatchObject({ code: 'forbidden' });
      }
    route.grants.interact = false;
    await expect(room.ackMention({ mentionId: 'm' })).rejects.toMatchObject({ code: 'forbidden' });
    await expect(room.readPeopleJournalPage({ limit: 1 })).resolves.toEqual({ events: [] });
    route.grants.read = false;
    await expect(delivery.lookupReceipt(receiptKey)).rejects.toMatchObject({ code: 'forbidden' });
    route.grants.read = true;
    route.grants.current = false;
    await expect(consult.lookupConsultReceipt(receiptKey)).rejects.toMatchObject({ code: 'forbidden' });
    expect(route.lookupReceipt).toHaveBeenCalledTimes(8);
  } finally {
    await route.close();
  }
});

it('does not infer ownership from package access or dispatch after an async authority check loses access', async () => {
  const route = collaborationRoute();
  Object.assign(route.access, {
    authorizeHost: () => true,
    authorizeHostOwner: undefined,
    authorizeSessionOwner: async () => {
      if (route.grants.own) route.grants.current = false;
      return route.grants.own;
    },
  });
  try {
    await route.client.connect();
    const delivery = await route.client.get(PoSessionCollaborationDeliveryContract, sessionParams);
    await delivery.lookupReceipt(receiptKey);
    expect(route.lookupReceipt).toHaveBeenCalledWith(
      receiptKey,
      expect.objectContaining({ principal: expect.objectContaining({ canHostOwner: false }) }),
    );
    route.grants.own = true;
    await expect(delivery.abortScoped({ scope: 'all' })).rejects.toMatchObject({ code: 'forbidden' });
    expect(route.ack).not.toHaveBeenCalled();
  } finally {
    await route.close();
  }
});

it.each(['mirror', 'humanActor', 'current', 'authorizeInteract', 'authorizeSession', 'collaboration'])(
  'fails closed for %s on a collaboration route',
  async (missing) => {
    const route = collaborationRoute();
    if (missing === 'mirror') Object.assign(route.session.host, { agentSession: {} });
    else Object.assign(route.access, { [missing]: undefined });
    try {
      await route.client.connect();
      const hold = route.client.get(PoSessionCollaborationDeliveryContract, sessionParams);
      if (missing === 'mirror') await expect(hold).rejects.toThrow('unsupported_on_mirrored_route');
      else await expect(hold).rejects.toMatchObject({ code: missing === 'humanActor' ? 'forbidden' : 'not_found' });
    } finally {
      await route.close();
    }
  },
);

it.each(['local', 'linked', 'hosted', 'view-only'])(
  'keeps emergency stop tied to live session grants (%s)',
  async (routeKind) => {
    const route = collaborationRoute();
    // Node sessionAccess grants own to the local host. Remote host and Cloud admin status alone never imply own.
    if (routeKind !== 'hosted') Object.assign(route.access, { humanActor: { kind: 'host' } });
    if (routeKind === 'linked') Object.assign(route.access, { cloudChat: true });
    route.grants.host = true;
    route.grants.own = routeKind === 'local' || routeKind === 'view-only';
    route.grants.interact = routeKind !== 'view-only';
    try {
      await route.client.connect();
      const room = await route.client.get(PoSessionCollaborationContract, sessionParams);
      const delivery = await route.client.get(PoSessionCollaborationDeliveryContract, sessionParams);
      const stop = () => room.setAssistantParticipation({ state: 'off', expectedRevision: 1 });
      const abort = () => delivery.abortScoped({ scope: 'all' });
      if (routeKind === 'local') {
        await expect(stop()).resolves.toEqual({ state: 'off', revision: 2 });
        await expect(abort()).resolves.toEqual({ ok: true });
        route.grants.own = false;
      }
      await expect(stop()).rejects.toMatchObject({ code: 'forbidden' });
      await expect(abort()).rejects.toMatchObject({ code: 'forbidden' });
      expect(route.ack).toHaveBeenCalledTimes(routeKind === 'local' ? 1 : 0);
    } finally {
      await route.close();
    }
  },
);

it.each(['linked', 'mirror'])('rejects durable room data on a %s route', async (kind) => {
  const route = collaborationRoute();
  Object.assign(route.access, { collaboration: { durable: true }, cloudChat: kind === 'linked' });
  if (kind === 'mirror') Object.assign(route.session.host, { agentSession: {} });
  try {
    await route.client.connect();
    await expect(route.client.get(PoSessionCollaborationDataContract, sessionParams)).rejects.toThrow(
      kind === 'mirror' ? 'unsupported_on_mirrored_route' : 'authoritative connection',
    );
  } finally {
    await route.close();
  }
});

it('rechecks host and interaction grants at durable approval commit, never mapping cancel to denial', async () => {
  const route = collaborationRoute();
  const sessionsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'po-decide-'));
  const db = await openSqliteSessionStorage(
    { sessionsRoot, ...sessionParams, historyOwnership: createHistoryOwnership() },
    context,
  );
  try {
    const prepared = await prepareSessionParticipation(
      { storage: db.storage, assertWritable: () => {}, release: async () => {} },
      's1',
    );
    prepared!.attach(route.session.host.runtime);
    const binding = sessionParticipation(route.session.host.runtime)!;
    Object.assign(route.access, { collaboration: { durable: true }, cloudChat: true });
    await route.client.connect();
    const room = await route.client.get(PoSessionCollaborationContract, sessionParams);
    const args = { approvalId: 'a', expectedRevision: 3, decision: 'approve' as const };
    await expect(room.decideApproval(args)).rejects.toThrow();
    let revoke = '';
    const decide = vi.fn<NonNullable<typeof binding.decide>>(async (_, __, ___, authority) => {
      if (revoke) Object.assign(route.grants, { [revoke]: false });
      if (!(await authority.recheck('s1'))) throw new Error('revoked');
    });
    const unbind = binding.bindDecision('s1', decide);
    await expect(room.decideApproval({ ...args, decision: 'cancel' })).rejects.toThrow();
    expect(decide).not.toHaveBeenCalled();
    for (revoke of ['host', 'interact']) {
      Object.assign(route.grants, { interact: true, host: true });
      await expect(room.decideApproval(args)).rejects.toThrow();
    }
    revoke = '';
    Object.assign(route.grants, { interact: true, host: false, own: true });
    await expect(room.decideApproval(args)).resolves.toEqual({ ok: true });
    expect(decide).toHaveBeenLastCalledWith(
      'a',
      3,
      'approve',
      expect.objectContaining({ actor: route.access.humanActor, hostOwner: false }),
    );
    unbind();
    await expect(room.decideApproval(args)).rejects.toThrow();
  } finally {
    await route.close();
    await db.session.close(context);
    await db.historyLease.release();
    await fs.rm(sessionsRoot, { recursive: true, force: true });
  }
});

it('revokes only matching viewer incarnations and cancels their pending channel receives', async () => {
  const receiveChannel = vi.fn();
  const hub = { ...threadHub().hub, receiveChannel };
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub: hub as unknown as HeadlessHub });
  let resolveLease!: (ok: boolean) => void;
  const lease = new Promise<boolean>((resolve) => {
    resolveLease = resolve;
  });
  let expired = false;
  const check = vi.fn((direction: string) => (expired && direction === 'inbound' ? lease : true));
  const clients = [1, 2].map((incarnation) =>
    createProtocolClient({
      openLink: async () =>
        linkTo(protocol, undefined, {
          viewerIdentity: { userId: 'a', incarnation },
          authorizeConnection: incarnation === 1 ? check : () => true,
        }),
    }),
  );
  try {
    const channels = await Promise.all(
      clients.map(async (client) => {
        await client.connect();
        return client.get(PoChannelsContract, { sessionId: 's1' });
      }),
    );
    expect(check).toHaveBeenCalledWith('outbound');
    check.mockClear();
    expired = true;
    const frame = { type: 'voice', payload: {} };
    const pending = channels[0]!.receive(frame).catch(() => undefined);
    await vi.waitFor(() => expect(check).toHaveBeenCalledWith('inbound'));
    protocol.revokeViewer((viewer) => viewer.userId === 'a' && viewer.incarnation === 1);
    resolveLease(true);
    await pending;
    expect(hub.disconnectChannels).toHaveBeenCalledTimes(1);
    expect(receiveChannel).not.toHaveBeenCalled();
    await channels[1]!.receive(frame);
    expect(receiveChannel).toHaveBeenCalledTimes(1);
  } finally {
    for (const client of clients) client.dispose();
    await protocol.close();
  }
});

it('rechecks positive owner proof for snapshots, targeted results, live updates and commands', async () => {
  let owner = true;
  const listeners = new Set<(event: HeadlessHubEvent) => void>();
  const receiveChannel = vi.fn<HeadlessHub['receiveChannel']>();
  const type = 'computer_use_state';
  const hub = {
    ...threadHub().hub,
    receiveChannel,
    channelFrames: (_id: string, connection: { hostOwnerVerified?: boolean }) => [
      { type, payload: { owner: connection.hostOwnerVerified } },
    ],
    channelFrameFor: () => ({ perConnection: true, payload: { redacted: true } }),
    onEvent: (listener: (event: HeadlessHubEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({ protocol: poProtocol, hub });
  const client = createProtocolClient({
    openLink: async () =>
      linkTo(protocol, undefined, {
        authorizeHostOwner: async () => owner,
        authorizeComputerUse: () => false,
        interactiveChannel: 'web',
      }),
  });
  try {
    await client.connect();
    const ref = client.hold(PoChannelsSelectContract, { sessionId: 's1', types: [type] });
    await ref.ready;
    await vi.waitFor(() => expect(ref.latest.value).toEqual({ [type]: { owner: true } }));
    await ref.receive({ type, payload: {} });
    const call = receiveChannel.mock.calls.at(-1)!;
    expect(call.slice(7)).toEqual([true, 'web', undefined]);
    const publish = (connectionId?: string) => {
      for (const listener of listeners)
        listener({
          kind: 'channel',
          sessionId: 's1',
          frameType: type,
          payload: { targets: ['window'] },
          connectionId,
        } as HeadlessHubEvent);
    };
    publish(call[3]);
    await vi.waitFor(() => expect(ref.latest.value).toEqual({ [type]: { targets: ['window'] } }));
    publish();
    await vi.waitFor(() => expect(ref.latest.value).toEqual({ [type]: { redacted: true } }));
    owner = false;
    publish(call[3]);
    await vi.waitFor(() => expect(ref.latest.value).toEqual({}));
    await ref.receive({ type, payload: { hostOwnerVerified: true } });
    expect(receiveChannel.mock.calls.at(-1)?.[7]).toBe(false);
  } finally {
    client.dispose();
    await protocol.close();
  }
});

it('intersects relay grants with live ACLs and workspace placement on hub and session links', async () => {
  const rows = Array.from({ length: 37 }, (_, i) => ({
    id: 's' + i,
    name: 'Session ' + i,
    workspaceId: 'w1',
    cwd: '/repo',
    createdAt: 0,
    parentSessionId: 's36',
    groups: ['hidden group'],
    pendingApprovalCount: 3,
    identity: { position: { id: 'p1', title: 'Hidden position' } },
  }));
  const lifecycle = createPoSessionLifecycle();
  for (const row of rows) lifecycle.begin(row.id, 'create');
  const invokePlugin = vi.fn<HeadlessHub['invokePlugin']>(async () => ({ ok: true }));
  const hub = {
    ...threadHub().hub,
    lifecycle,
    invokePlugin,
    sessionIdentity: () => ({ position: { id: 'p1', title: 'Hidden position' } }),
    snapshot: () => rows.slice(1),
    session: (id: string) => rows.slice(1).find((row) => row.id === id),
    workspaces: () => [
      { id: 'w1', root: '/repo' },
      { id: 'w2', root: '/secret' },
    ],
    compositionRevisions: () => ({ 'workspace:w2': 42 }),
  } as unknown as HeadlessHub;
  const protocol = createHeadlessProtocol({
    protocol: poProtocol,
    hub,
    dormantSessions: () => [{ sessionId: 's0', name: 'Dormant', cwd: '/repo', workspaceId: 'w1', createdAt: 'now' }],
  });
  const scope = {
    view: true,
    send: false,
    start: false,
    reviewApprovals: false,
    workspaces: [{ workspaceId: 'w1', sessionIds: rows.slice(0, 22).map((row) => row.id) }],
  };
  const clients = ['/api/ws', '/api/workspaces/w1/sessions/s1/ws'].map((path) =>
    createProtocolClient({
      openLink: async () =>
        linkTo(protocol, undefined, {
          mount: parsePoSocketPath(path)!,
          accountRelay: {
            protocolVersion: 1,
            issuer: 'i',
            subject: 'p',
            org: 'o',
            hostId: 'h',
            linkBinding: 'l',
            enrollmentGeneration: 'g',
            deviceAdmissionId: 'd',
            grantEpoch: 'e',
          },
          accountRelayScope: () => scope,
          authorizeSession: (id) => id !== 's21',
          authorizeInteract: (id) => id !== 's2',
          authorizeHost: () => true,
          authorizeHostOwner: () => true,
        }),
    }),
  );
  try {
    await Promise.all(clients.map((client) => client.connect()));
    const [host, session] = await Promise.all(clients.map((client) => client.get(PoHubContract, {})));
    const rights = await clients[0]!.get(PoHubAccessContract, {});
    const states = await clients[0]!.get(PoHubLifecycleContract, {});
    const expected = rows
      .slice(0, 21)
      .map((row) => row.id)
      .sort();
    for (const feed of [host!.sessions.value, rights.interact.value, states.sessions.value])
      expect(Object.keys(feed).sort()).toEqual(expected);
    expect(host!.sessions.value.s0?.dormant).toBe(true);
    expect(host!.sessions.value.s1?.parentSessionId).toBeUndefined();
    expect(host!.sessions.value.s1?.pendingApprovalCount).toBeUndefined();
    // A relayed viewer never learns who fills a position, whether the session is live or dormant.
    for (const id of ['s0', 's1']) expect(host!.sessions.value[id]).not.toHaveProperty('identity');
    expect(Object.keys(host!.workspaces.value)).toEqual(['w1']);
    expect(host!.compositions.value).toEqual({});
    expect(Object.keys(session!.sessions.value)).toEqual(['s1']);
    expect(rights.interact.value.s1).toBe(false);
    const snapshot = {
      mount: { scope: 'host' as const },
      service: 'approval',
      method: 'snapshot',
      input: { offset: 0 },
    };
    await expect(host!.invoke(snapshot)).rejects.toThrow();
    scope.reviewApprovals = true;
    await expect(host!.invoke({ ...snapshot, service: 'po.protocol-forward' })).rejects.toThrow();
    await expect(session!.invoke(snapshot)).rejects.toThrow();
    await host!.invoke(snapshot);
    expect(invokePlugin).toHaveBeenCalledOnce();
    const caller = invokePlugin.mock.calls[0]![2]!;
    expect(caller.hostOwner).toBe(false);
    expect(caller.accountRelayApproval?.('s1')).toBe(true);
    expect(caller.accountRelayApproval?.('s2')).toBe(false);
    expect(caller.accountRelayApproval?.('s36')).toBe(false);
    scope.send = true;
    rows[3]!.workspaceId = 'w2';
    protocol.reauthorize();
    await vi.waitFor(() => expect(rights.interact.value.s1).toBe(true));
    expect(rights.interact.value.s2).toBe(false);
    expect(host!.sessions.value.s3).toBeUndefined();
    scope.reviewApprovals = false;
    expect(caller.accountRelayApproval?.('s1')).toBe(false);
  } finally {
    for (const client of clients) client.dispose();
    await protocol.close();
  }
});

it('clears a stale request context on inbound protocol frames without weakening scope checks', async () => {
  const host = await PoServerScope.open('host');
  const identity = { resolve: vi.fn(async () => ({ profileId: 'person-1', name: 'Ada' })) };
  await host.install([
    scopePlugin(
      'profile-fixture',
      async (scope) => {
        await scope.provide(PO_HUMAN_IDENTITY_CONTRACT, identity);
      },
      { level: 'host' },
    ),
  ]);
  const lease = makeGenerationGate().admitRequest()!;
  const stale = lease.run(() => generationContext.current())!;
  lease.release();
  expect(() => generationContext.run(stale, () => host.resolve(PO_HUMAN_IDENTITY_CONTRACT))).toThrow(
    "Stale request context cannot resolve 'po/human-identity' after handoff.",
  );
  const invokePlugin = vi.fn<HeadlessHub['invokePlugin']>(async () => {
    const resolved = host.resolve(PO_HUMAN_IDENTITY_CONTRACT);
    if (!resolved) throw new Error('missing identity');
    return resolved.resolve({ kind: 'member', issuer: 'issuer', subject: 'ada' });
  });
  const protocol = createHeadlessProtocol({
    protocol: poProtocol,
    hub: { ...threadHub().hub, invokePlugin } as unknown as HeadlessHub,
  });
  const client = createTextLink({
    send: (text) => queueMicrotask(() => generationContext.run(stale, () => server.deliver(text))),
    close: () => server.ended('closed'),
  });
  const server = createTextLink(
    {
      send: (text) => queueMicrotask(() => client.deliver(text)),
      close: () => client.ended('closed'),
    },
    { waitForPeer: true },
  );
  protocol.accept(server.link);
  const rpc = createProtocolClient({ openLink: async () => client.link });
  try {
    await rpc.connect();
    const hubClient = await rpc.get(PoHubContract, {});
    await expect(
      hubClient.invoke({ mount: { scope: 'host' }, service: 'test', method: 'prompt', input: {} }),
    ).resolves.toEqual({ profileId: 'person-1', name: 'Ada' });
    expect(identity.resolve).toHaveBeenCalledOnce();
  } finally {
    rpc.dispose();
    await protocol.close();
    await host.dispose();
  }
});

it('encodes explicit unknown backgroundWorkActive as schema-valid po.hub@1 extension key', () => {
  const baseSession = {
    id: 's1',
    name: 'Session One',
    cwd: '/repo',
    createdAt: '2026-01-01T00:00:00.000Z',
    host: {} as HeadlessHubSession['host'],
  } satisfies HeadlessHubSession;

  const omitted = sessionView(baseSession);
  expect('backgroundWorkActive' in omitted).toBe(false);
  expect('backgroundWorkUnknown' in omitted).toBe(false);
  expect(Value.Check(HubSessionSchema, omitted)).toBe(true);
  expect(Value.Check(SessionSummarySchema, omitted)).toBe(true);

  const explicitUndefined = sessionView({ ...baseSession, backgroundWorkActive: undefined });
  expect('backgroundWorkActive' in explicitUndefined).toBe(false);
  expect('backgroundWorkUnknown' in explicitUndefined).toBe(false);
  expect(Value.Check(HubSessionSchema, explicitUndefined)).toBe(true);
  expect(Value.Check(SessionSummarySchema, explicitUndefined)).toBe(true);

  const unknown = sessionView({ ...baseSession, backgroundWorkActive: null });
  expect('backgroundWorkActive' in unknown).toBe(false);
  expect(unknown.backgroundWorkUnknown).toBe(true);
  expect(Value.Check(HubSessionSchema, unknown)).toBe(true);
  // Guardrail: raw null is invalid under the pinned po.hub@1 wire schema, while HTTP SessionSummarySchema accepts it.
  expect(Value.Check(HubSessionSchema, { ...omitted, backgroundWorkActive: null })).toBe(false);
  expect(Value.Check(SessionSummarySchema, { ...omitted, backgroundWorkActive: null })).toBe(true);

  const active = sessionView({ ...baseSession, backgroundWorkActive: true });
  expect(active.backgroundWorkActive).toBe(true);
  expect('backgroundWorkUnknown' in active).toBe(false);
  expect(Value.Check(HubSessionSchema, active)).toBe(true);
  expect(Value.Check(SessionSummarySchema, active)).toBe(true);

  const inactive = sessionView({ ...baseSession, backgroundWorkActive: false });
  expect(inactive.backgroundWorkActive).toBe(false);
  expect('backgroundWorkUnknown' in inactive).toBe(false);
  expect(Value.Check(HubSessionSchema, inactive)).toBe(true);
  expect(Value.Check(SessionSummarySchema, inactive)).toBe(true);
});
