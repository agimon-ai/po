import { PoProtocolError, UPDATE_REQUIRED, type PoRefStatus as RefStatus } from '@agimon-ai/po-core/sessionProtocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SealedHttpRequest } from '../src/adapters/remoteHttp';
/** A protocol client and host whose held references the test drives, like the real client's update path. */
const fake = vi.hoisted(() => ({
  holds: [] as Array<{ contract: unknown; ref: Record<string, unknown> & { status(status: string): void } }>,
  states: new Set<(change: { state: string }) => void>(),
  /** The sealed HTTP requests the connection sends. */
  request: vi.fn(async (_request: SealedHttpRequest) => Response.json({ ok: true })),
  client: undefined as unknown as {
    connected: boolean;
    updateRequired: boolean;
    reportError: ReturnType<typeof vi.fn>;
  },
}));
const foreground = vi.hoisted(() => ({ listener: undefined as ((state: string) => void) | undefined }));
vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: (_event: string, listener: (state: string) => void) => {
      foreground.listener = listener;
      return { remove: vi.fn() };
    },
  },
}));

vi.mock('@agimon-ai/po-core/protocolTransport', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-core/protocolTransport')>();
  const { isUpdateRequired } = await import('@agimon-ai/po-core/sessionProtocol');
  const readable = () => ({ value: undefined, subscribe: () => () => undefined });
  const hold = (contract: unknown) => {
    const listeners = new Set<(status: RefStatus) => void>();
    const ref = {
      error: undefined as unknown,
      ready: new Promise<void>(() => undefined),
      sessions: readable(),
      workspaces: readable(),
      pending: readable(),
      compositions: readable(),
      latest: readable(),
      alive: readable(),
      state: readable(),
      revisions: readable(),
      interact: readable(),
      settings: readable(),
      onStatus(listener: (status: RefStatus) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      status(status: string) {
        for (const listener of listeners) listener(status as RefStatus);
      },
      release: vi.fn(),
    };
    fake.holds.push({ contract, ref });
    return ref;
  };
  const emit = (state: string) => {
    for (const listener of fake.states) listener({ state });
  };
  return {
    ...actual,
    createProtocolClient: () => {
      fake.client = {
        connected: true,
        updateRequired: false,
        reportError: vi.fn((error: unknown) => {
          if (fake.client.updateRequired || !isUpdateRequired(error)) return;
          fake.client.updateRequired = true;
          emit('update_required');
          fake.client.connected = false;
          emit('disconnected');
        }),
      };
      return Object.assign(fake.client, {
        hold,
        connect: vi.fn(async () => {
          if (fake.client.updateRequired) throw new PoProtocolError({ code: UPDATE_REQUIRED, message: 'update' });
        }),
        disconnect: vi.fn(),
        dispose: vi.fn(),
        onConnectionStateChange(listener: (change: { state: string }) => void) {
          fake.states.add(listener);
          return () => fake.states.delete(listener);
        },
      });
    },
  };
});
vi.mock('@agimon-ai/po-web-dashboard/core', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-web-dashboard/core')>()),
  bindSessionProtocol: () => () => undefined,
  bindThreadReader: () => () => undefined,
  createPagedTranscript: () => ({
    initialize: async () => undefined,
    publish: () => undefined,
    dispose: () => undefined,
  }),
  releaseProtocolTranscript: () => undefined,
}));
vi.mock('../src/adapters/remoteSocket', () => ({ createNativeProtocolLink: () => async () => ({}) }));

import { PoHubContract, PoSessionContract } from '@agimon-ai/po-core/sessionProtocol';
import { AppState } from 'react-native';

import { createConnection } from '../src/services/connection';
import { startSessionRuntime } from '../src/services/sessionRuntime';

const { request } = fake;

const outdated = () =>
  new PoProtocolError({ code: UPDATE_REQUIRED, message: 'po.session does not cover the consumer' });
const holdsOf = (contract: unknown) => fake.holds.filter((hold) => hold.contract === contract);

beforeEach(() => {
  vi.useFakeTimers();
  fake.holds = [];
  fake.states.clear();
  request.mockClear();
  AppState.currentState = 'active';
});

afterEach(() => {
  vi.useRealTimers();
});

describe('po-native when the server needs a newer app', () => {
  it('shows one notice, reports it once, and neither re-authenticates nor re-opens the session', async () => {
    const onUpdateRequired = vi.fn();
    const onReconnectNeeded = vi.fn();
    const connection = createConnection({
      http: {} as never,
      channels: {} as never,
      sealed: request,
      Socket: class {} as never,
      onSessions: vi.fn(),
      onWorkspaces: vi.fn(),
      onNotice: vi.fn(),
      onChannel: vi.fn(),
      onThreadFrame: vi.fn(),
      onReconnectNeeded,
      onUpdateRequired,
    });
    const runtime = startSessionRuntime(connection.client);
    await vi.advanceTimersByTimeAsync(0);
    holdsOf(PoHubContract)[0]!.ref.status('live');
    runtime.focus('s1');

    const session = holdsOf(PoSessionContract)[0]!.ref;
    session.error = outdated();
    session.status('gone');
    await vi.advanceTimersByTimeAsync(7_000);

    expect(onUpdateRequired).toHaveBeenCalledOnce();
    expect(onReconnectNeeded).not.toHaveBeenCalled();
    expect(holdsOf(PoSessionContract)).toHaveLength(1);
    expect(holdsOf(PoHubContract)).toHaveLength(1);
    expect(request).toHaveBeenCalledOnce();
    const body = request.mock.calls[0]![0].body;
    if (typeof body !== 'string') throw new Error('Expected telemetry JSON text.');
    expect(JSON.parse(body)).toEqual({
      v: 1,
      events: [{ name: 'web.browser.update_required' }],
    });
    runtime.stop();
    connection.close();
  });

  it('still re-authenticates after an ordinary dropped hub', async () => {
    const onReconnectNeeded = vi.fn();
    const connection = createConnection({
      http: {} as never,
      channels: {} as never,
      sealed: request,
      Socket: class {} as never,
      onSessions: vi.fn(),
      onWorkspaces: vi.fn(),
      onNotice: vi.fn(),
      onChannel: vi.fn(),
      onThreadFrame: vi.fn(),
      onReconnectNeeded,
    });
    const hub = holdsOf(PoHubContract)[0]!.ref;
    hub.status('live');
    hub.status('loading');
    expect(onReconnectNeeded).toHaveBeenCalledOnce();
    connection.close();
  });
});

it('backs off failed opens, pauses background retries, resumes immediately, and resets after connection', async () => {
  const connection = createConnection({
    http: {} as never,
    channels: {} as never,
    sealed: request,
    Socket: class {} as never,
    onSessions: vi.fn(),
    onWorkspaces: vi.fn(),
    onNotice: vi.fn(),
    onChannel: vi.fn(),
    onThreadFrame: vi.fn(),
    onReconnectNeeded: vi.fn(),
  });
  const connect = vi.mocked(connection.client.connect);
  connect.mockRejectedValue(new Error('offline'));
  fake.client.connected = false;
  const runtime = startSessionRuntime(connection.client);
  await vi.advanceTimersByTimeAsync(0);
  expect(connect).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(700);
  expect(connect).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1_399);
  expect(connect).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(connect).toHaveBeenCalledTimes(3);
  AppState.currentState = 'background';
  foreground.listener!('background');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(connect).toHaveBeenCalledTimes(3);
  AppState.currentState = 'active';
  foreground.listener!('active');
  await vi.advanceTimersByTimeAsync(0);
  expect(connect).toHaveBeenCalledTimes(4);
  connect.mockResolvedValue(undefined);
  await vi.advanceTimersByTimeAsync(5_600);
  expect(connect).toHaveBeenCalledTimes(5);
  fake.client.connected = true;
  for (const listener of fake.states) listener({ state: 'disconnected' });
  await vi.advanceTimersByTimeAsync(700);
  expect(connect).toHaveBeenCalledTimes(6);
  runtime.stop();
  connection.close();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(connect).toHaveBeenCalledTimes(6);
});
