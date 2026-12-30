import type { ProtocolClient } from '@agimon-ai/po-core/sessionProtocol';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  hold: vi.fn(),
  protocol: vi.fn(() => vi.fn()),
  paged: vi.fn(() => ({
    attachReader: vi.fn(),
    detachReader: vi.fn(),
    initialize: vi.fn(async () => {}),
    publish: vi.fn(),
    dispose: vi.fn(),
  })),
  currentState: 'active',
  appListeners: new Set<() => void>(),
  voiceListeners: new Set<() => void>(),
}));
vi.mock('react-native', () => ({
  AppState: {
    get currentState() {
      return state.currentState;
    },
    addEventListener: (_event: string, listener: () => void) => {
      state.appListeners.add(listener);
      return { remove: () => state.appListeners.delete(listener) };
    },
  },
}));
vi.mock('@agimon-ai/po-web-dashboard/core', () => ({
  configureOfflineOutboxStorage: async () => undefined,
  purgeOutboxForAuthority: async () => undefined,
  applySessionFrame: vi.fn(),
  bindSessionProtocol: state.protocol,
  bindThreadReader: () => vi.fn(),
  refreshSessionFacts: vi.fn(),
  releaseProtocolTranscript: vi.fn(),
  createPagedTranscript: state.paged,
  NATIVE_TRANSCRIPT_BYTE_BUDGET: 8192,
  heldVoiceSessions: {
    subscribe: (listener: () => void) => {
      state.voiceListeners.add(listener);
      return { unsubscribe: () => state.voiceListeners.delete(listener) };
    },
  },
}));

import { startSessionRuntime, type SessionRuntime } from '../src/services/sessionRuntime';

let runtime: SessionRuntime;
let voice = false;
let disconnected: () => void;
const connect = vi.fn();
function start() {
  runtime = startSessionRuntime(
    {
      connected: false,
      hold: state.hold,
      connect,
      dispose: vi.fn(),
      onConnectionStateChange: (listener: (change: { state: string }) => void) => {
        disconnected = () => listener({ state: 'disconnected' });
        return vi.fn();
      },
    } as unknown as ProtocolClient,
    undefined,
    undefined,
    undefined,
    () => state.currentState === 'active' || voice,
  );
}
function appState(value: string) {
  state.currentState = value;
  for (const listener of state.appListeners) listener();
}
beforeEach(() => {
  vi.useFakeTimers();
  voice = false;
  state.currentState = 'active';
  connect.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  runtime?.stop();
  expect(state.appListeners.size).toBe(0);
  expect(state.voiceListeners.size).toBe(0);
  vi.useRealTimers();
});

it.each([false, true])('reconnects in the background only with voice (%s)', async (held) => {
  voice = held;
  appState('background');
  start();
  await vi.advanceTimersByTimeAsync(700);
  expect(connect).toHaveBeenCalledTimes(held ? 1 : 0);
  disconnected();
  await vi.advanceTimersByTimeAsync(700);
  expect(connect).toHaveBeenCalledTimes(held ? 2 : 0);
});

it('does not cancel or accelerate a pending retry when voice goes into the background', async () => {
  voice = true;
  start();
  await Promise.resolve();
  disconnected();
  await vi.advanceTimersByTimeAsync(300);
  appState('background');
  await vi.advanceTimersByTimeAsync(399);
  expect(connect).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(connect).toHaveBeenCalledTimes(2);
});

it('preserves foreground-only retries for a no-voice host and resumes on return', async () => {
  start();
  await Promise.resolve();
  disconnected();
  appState('background');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(connect).toHaveBeenCalledTimes(1);
  appState('active');
  expect(connect).toHaveBeenCalledTimes(2);
});

it('runs a blocked retry when a voice hold is acquired in the background', async () => {
  appState('background');
  start();
  expect(connect).not.toHaveBeenCalled();
  voice = true;
  for (const listener of state.voiceListeners) listener();
  expect(connect).toHaveBeenCalledOnce();
});

it('keeps paged child observers separate from the command owner, including across reconnect', async () => {
  const refs: { release: ReturnType<typeof vi.fn>; publish?: (data: object) => void }[] = [];
  state.hold.mockImplementation(() => {
    const ref: (typeof refs)[number] = { release: vi.fn() };
    refs.push(ref);
    return {
      ...ref,
      ready: Promise.resolve(),
      onStatus: () => vi.fn(),
      alive: { subscribe: () => vi.fn() },
      state: {
        subscribe: (fn: (data: object) => void) => {
          ref.publish = fn;
          return vi.fn();
        },
      },
    };
  });
  start();
  runtime.focus('owner');
  const first = runtime.watchChildSessionTranscript('child');
  const second = runtime.watchChildSessionTranscript('child');
  await vi.advanceTimersByTimeAsync(0);
  expect(state.protocol).toHaveBeenCalledTimes(1);
  expect(state.paged).toHaveBeenCalledTimes(2);
  const child = state.paged.mock.results[1].value;
  expect(child.initialize).toHaveBeenCalledOnce();
  refs[1].publish?.({ sequence: 2 });
  expect(child.publish).toHaveBeenCalledWith({ sequence: 2 });
  first();
  first();
  expect(refs[1].release).not.toHaveBeenCalled();
  disconnected();
  await vi.advanceTimersByTimeAsync(700);
  expect(child.dispose).not.toHaveBeenCalled();
  expect(child.detachReader).toHaveBeenCalledOnce();
  expect(child.attachReader).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ preserveDetached: true }),
  );
  expect(state.paged).toHaveBeenCalledTimes(2);
  expect(refs).toHaveLength(4);
  second();
  expect(child.dispose).toHaveBeenCalledOnce();
  expect(refs[3].release).toHaveBeenCalledOnce();
  expect(refs[2].release).not.toHaveBeenCalled();
});
