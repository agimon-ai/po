// @vitest-environment jsdom
import { createRequire } from 'node:module';

import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { requestDefaultLive } from '../src/extensions/workspaces/sessions/(frontend)/_lib/liveStart';
import * as handoff from '../src/extensions/workspaces/sessions/(frontend)/_lib/useVoiceHandoff';
import {
  activeVoiceSession,
  voiceMediaBrowserState,
  voiceMediaPageRuntime,
  voiceLiveStart,
  voiceSwitchPending,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/voiceMediaWakeStore';
import { voiceMicrophone } from '../src/extensions/workspaces/sessions/(frontend)/_lib/voiceMicrophoneStore';
import { voiceReceiptChannel } from '../src/extensions/workspaces/sessions/(frontend)/_lib/voiceReceipt';
import group from '../src/extensions/workspaces/sessions/(frontend)/activity-group/voice.web';
import type { VoiceActivityCardProps } from '../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceActivityCard';
import { VoiceActivitySection } from '../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceActivitySection';

// This package also typechecks without the DOM library for its native and server builds.
interface TestElement {
  textContent?: string;
  append(child: TestElement): void;
  remove(): void;
  click(): void;
  querySelector(selector: string): TestElement | null;
  querySelectorAll(selector: string): Iterable<TestElement>;
}
const { createRoot } = createRequire(import.meta.url)('react-dom/client') as {
  createRoot(element: TestElement): { render(node: ReactNode): void; unmount(): void };
};
const document = (globalThis as unknown as { document: { body: TestElement; createElement(tag: string): TestElement } })
  .document;

const mocks = vi.hoisted(() => ({
  liveStatus: vi.fn(),
  control: vi.fn(),
  prepare: vi.fn(),
  view: vi.fn(),
  mode: 'live',
}));
vi.mock('../generated/client', () => ({
  voice: {
    host: { liveStatus: mocks.liveStatus },
    session: () => ({
      control: mocks.control,
      status: async () => ({ ok: true, data: { mode: mocks.mode, media: { realtime: true } } }),
    }),
  },
}));
vi.mock('../src/extensions/workspaces/sessions/(frontend)/fill/_lib/voiceActivityView', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../src/extensions/workspaces/sessions/(frontend)/fill/_lib/voiceActivityView')
    >();
  return { ...actual, voiceActivityView: mocks.view };
});
vi.mock('../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceActivityCard', () => ({
  VoicePreflight: () => null,
  VoiceActivityCard: ({ receipt, picker, ownershipActions, preflight, actions }: VoiceActivityCardProps) =>
    createElement(
      'div',
      {},
      receipt,
      actions.moveDailyWorkHere && createElement('button', { onClick: actions.moveDailyWorkHere }, 'Move daily'),
      actions.routeLiveHere && createElement('button', { onClick: actions.routeLiveHere }, 'Move Live'),
      createElement('button', { onClick: () => picker?.onPick('live') }, 'Live'),
      createElement('button', { onClick: () => ownershipActions?.retry() }, 'Retry ownership'),
      createElement('button', { onClick: () => ownershipActions?.takeOver() }, 'Take over'),
      preflight?.kind === 'checking' ? createElement('output', {}, 'Checking Live sign-in…') : null,
      preflight?.kind === 'failed' || preflight?.kind === 'unknown'
        ? createElement(
            'div',
            {},
            createElement(
              'p',
              { role: 'alert' },
              preflight.kind === 'failed' ? 'Live status check failed.' : 'Po could not confirm Live sign-in.',
            ),
            createElement('button', { onClick: preflight.onRetry }, 'Try again'),
            preflight.kind === 'unknown' && (preflight.unknownCount ?? 0) >= 2 && preflight.onStartAnyway
              ? createElement('button', { onClick: preflight.onStartAnyway }, 'Try starting Live anyway')
              : null,
          )
        : null,
    ),
}));

let container: TestElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  mocks.view.mockReturnValue({ mode: 'auto' });
  mocks.control.mockResolvedValue({ ok: true, data: {} });
  mocks.prepare.mockResolvedValue({ clientId: 'browser', connectionId: 'lease' });
  voiceMediaPageRuntime.update(() => ({ prepareLiveActivation: mocks.prepare }) as never);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  voiceMediaPageRuntime.reset();
  voiceMediaBrowserState.reset();
  voiceSwitchPending.reset();
  voiceLiveStart.reset();
  vi.resetAllMocks();
});

const button = (text: string) => [...container.querySelectorAll('button')].find((entry) => entry.textContent === text);
const click = async (text: string) => act(async () => button(text)!.click());
async function mount(canInteract = false) {
  await act(async () =>
    root.render(
      createElement(VoiceActivitySection, {
        sessionId: 's',
        canInteract,
        ownerLiveStatus: {
          authorization: 'interactive',
          connection: 'connected',
          freshness: 'live',
          authGeneration: '1',
        },
        statuses: {},
        registeredModes: ['voice-auto'],
        openTab: vi.fn(),
        openTransientTab: vi.fn(),
        closeTransientTab: vi.fn(),
        fileTabFor: vi.fn(),
        renderThread: vi.fn(),
        appendComposerDraft: vi.fn(),
        attachComposerContext: vi.fn(),
        attachComposerCapture: vi.fn(),
        contextActionsFor: vi.fn(),
        sendSessionFrame: vi.fn(),
        renderSlot: vi.fn(),
        slotData: () => [],
      }),
    ),
  );
}

it('stays hidden until Voice is turned on, then shows while Live starts', () => {
  expect(group.requiredMode).toBe('voice-auto');
  expect(group.activeSource!.isActive('s')).toBe(false);
  voiceLiveStart.update(() => ({ sessionId: 's', at: Date.now() }));
  expect(group.activeSource!.isActive('s')).toBe(true);
  expect(group.activeSource!.isActive('other')).toBe(false);
  voiceLiveStart.reset();
  expect(group.activeSource).toBeDefined();
  expect(group.marksBackgroundWork).toBe(false);
});

it('never starts capture on open', async () => {
  mocks.view.mockReturnValue({ mode: 'off' });
  await mount(true);
  await click('Daily Work');
  expect(button('Start Daily Work')).toBeDefined();
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.control).not.toHaveBeenCalled();
});

it('blocks initial web 404 and retries only status', async () => {
  mocks.liveStatus.mockResolvedValue({ ok: false, status: 404, error: 'Not found' });
  await mount();
  await click('Live');
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('Live status check failed.');
  await click('Try again');
  expect(mocks.liveStatus).toHaveBeenCalledTimes(2);
  expect(mocks.prepare).not.toHaveBeenCalled();
  expect(mocks.control).not.toHaveBeenCalled();
});

it('requires two consecutive unknowns and a separate explicit Live override', async () => {
  mocks.liveStatus.mockResolvedValue({ ok: true, data: { state: 'disabled' } });
  await mount();
  await click('Live');
  expect(button('Try starting Live anyway')).toBeUndefined();
  expect(mocks.prepare).not.toHaveBeenCalled();
  await click('Try again');
  expect(button('Try starting Live anyway')).toBeDefined();
  expect(mocks.prepare).not.toHaveBeenCalled();
  await click('Try starting Live anyway');
  expect(mocks.prepare).toHaveBeenCalledOnce();
  expect(mocks.control).toHaveBeenCalledWith({
    body: { action: 'switch', mode: 'live', browser: { clientId: 'browser', connectionId: 'lease' } },
  });
});

it('checks status before both ownership Retry and Take over can prepare Live media', async () => {
  mocks.liveStatus.mockResolvedValueOnce({ ok: true, data: { state: 'disabled', signedIn: true } });
  mocks.liveStatus.mockResolvedValue({ ok: false, status: 404 });
  mocks.control.mockResolvedValueOnce({
    ok: true,
    data: { ownershipConflict: { owner: { generation: 42, deviceName: 'Other' } } },
  });
  await mount();
  await click('Live');
  expect(mocks.prepare).toHaveBeenCalledOnce();
  await click('Retry ownership');
  await click('Take over');
  expect(mocks.liveStatus).toHaveBeenCalledTimes(3);
  expect(mocks.prepare).toHaveBeenCalledOnce();
  expect(mocks.control).toHaveBeenCalledOnce();
});

it('also guards ownership actions supplied by the global browser media runtime', async () => {
  const retry = vi.fn();
  const takeOver = vi.fn();
  voiceMediaBrowserState.update(() => ({
    sessionId: null,
    phase: 'conflict',
    ownershipConflict: {
      code: 'VOICE_OWNERSHIP_CONFLICT',
      owner: { deviceId: 'desk', instanceId: 'run', connectionId: 'lease', generation: 42, deviceName: 'Desk' },
    },
    actions: { retry, takeOver },
  }));
  mocks.liveStatus.mockResolvedValue({ ok: true, data: { signedIn: false } });
  await mount();
  await click('Retry ownership');
  await click('Take over');
  expect(mocks.liveStatus).toHaveBeenCalledTimes(2);
  expect(retry).not.toHaveBeenCalled();
  expect(takeOver).not.toHaveBeenCalled();
});

it('binds receipts only to the connected interactive session and clears on media loss', async () => {
  voiceMediaBrowserState.update(() => ({ sessionId: 's', phase: 'connected' }));
  try {
    await mount(true);
    const waiting = { kind: 'waiting_for_tool', registrationGeneration: 1, revision: 1 } as const;
    await act(async () => voiceReceiptChannel.apply('other', waiting));
    expect(container.textContent).not.toContain('waiting_for_tool');
    await act(async () => voiceReceiptChannel.apply('s', waiting));
    expect(container.textContent).toContain('waiting_for_tool');
    await mount(false);
    expect(container.textContent).not.toContain('waiting_for_tool');
    await mount(true);
    await act(async () => voiceMediaBrowserState.reset());
    expect(container.textContent).not.toContain('waiting_for_tool');
    expect(mocks.control).not.toHaveBeenCalled();
    expect(mocks.prepare).not.toHaveBeenCalled();
  } finally {
    await act(async () => {
      voiceReceiptChannel.drop('s');
      voiceReceiptChannel.drop('other');
    });
  }
});

it('keeps device selection separate from an explicit move and locks it during submission', async () => {
  const { VoiceDeviceSelector } =
    await import('../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceOwnershipView');
  const devices = ['Phone', 'Tablet'].map((label, index) => ({
    logicalDeviceId: 'device' + index,
    registrationId: 'endpoint' + index,
    registrationGeneration: 1,
    deviceCatalogRevision: 'v1',
    label,
  }));
  const select = vi.fn();
  const move = vi.fn();
  const show = async (index: number, pending = false) =>
    act(async () =>
      root.render(
        createElement(VoiceDeviceSelector, {
          handoff: { mode: 'live', devices, selected: devices[index], select, move, pending, secondsLeft: 0 },
        }),
      ),
    );
  await show(0);
  await act(async () => [...container.querySelectorAll('[role="radio"]')][1]!.click());
  expect(select).toHaveBeenCalledExactlyOnceWith(devices[1]);
  expect(move).not.toHaveBeenCalled();
  await show(1);
  await click('Move Live to Tablet');
  expect(move).toHaveBeenCalledOnce();
  await show(1, true);
  await click('Move Live to Tablet');
  expect(move).toHaveBeenCalledOnce();
});

it('offers Move now only while Daily Work is waiting and reports the Live buffer separately', async () => {
  const { VoiceActivityCard } = await vi.importActual<
    typeof import('../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceActivityCard')
  >('../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceActivityCard');
  const moveNow = vi.fn();
  const cancel = vi.fn();
  const show = async (live: boolean, secondsLeft = 12) =>
    act(async () =>
      root.render(
        createElement(VoiceActivityCard, {
          state: { kind: live ? 'live-elsewhere' : 'daily-elsewhere' },
          actions: {},
          pending: false,
          error: null,
          handoff: {
            devices: [],
            select: vi.fn(),
            pending: false,
            secondsLeft,
            moveNow,
            cancel,
            transfer: {
              mode: live ? 'live' : 'dailyWork',
              phase: live ? 'held' : 'waiting',
              transferId: 'transfer',
              sourceSessionId: 'Planning',
              targetSessionId: 'Research',
              targetDeviceId: 'desk',
              heldCount: live ? 3 : 1,
              heldBytes: live ? 12288 : undefined,
              deadlineMs: 12000,
              terminalOutcome: null,
            },
          },
        }),
      ),
    );
  await show(false);
  expect(container.textContent).toContain('12 seconds left');
  expect(container.textContent).toContain('leave the tool running in Planning');
  await click('Move now');
  expect(moveNow).toHaveBeenCalledOnce();
  await show(false, 0);
  await click('Move now');
  expect(moveNow).toHaveBeenCalledOnce();
  await show(true);
  expect(button('Move now')).toBeUndefined();
  expect(container.textContent).toContain('3 of 16 requests held');
  expect(container.textContent).toContain('12 of 64 KiB used');
  await click('Cancel move');
  expect(cancel).toHaveBeenCalledOnce();
});

it('only routes from a connected session on an explicit click and never falls back on a stale endpoint', async () => {
  const move = vi.fn();
  const shared = { devices: [], select: vi.fn(), secondsLeft: 0, pending: false };
  const read = vi.spyOn(handoff, 'useVoiceHandoff').mockReturnValue({ ...shared, mode: 'dailyWork', move });
  try {
    mocks.view.mockReturnValue({ mode: 'off' });
    activeVoiceSession.update(() => 'source');
    await mount(false);
    expect(button('Move daily')).toBeUndefined();
    await mount(true);
    expect(move).not.toHaveBeenCalled();
    await click('Move daily');
    expect(move).toHaveBeenCalledOnce();
    expect(mocks.control).not.toHaveBeenCalled();
    mocks.liveStatus.mockResolvedValue({ ok: true, data: { activeSessionId: 'source' } });
    read.mockReturnValue({ ...shared, hasSelection: true });
    await act(async () =>
      voiceMediaBrowserState.update(() => ({
        sessionId: null,
        phase: 'connected',
        realtime: { connection: 'connected', speaking: false, listening: false, muted: true },
      })),
    );
    expect(button('Move Live')).toBeUndefined();
    read.mockReturnValue({ ...shared, mode: 'live', move });
    await mount(true);
    expect(move).toHaveBeenCalledOnce();
    await click('Move Live');
    expect(move).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.render(null));
    read.mockRestore();
    activeVoiceSession.reset();
  }
});

it('treats a connected call as its own when the host says so, before the session status arrives', async () => {
  mocks.view.mockReturnValue({ mode: 'off' });
  const connected = () =>
    act(async () =>
      voiceMediaBrowserState.update(() => ({
        sessionId: null,
        phase: 'connected',
        realtime: { connection: 'connected', speaking: false, listening: true, muted: false },
      })),
    );
  mocks.liveStatus.mockResolvedValue({ ok: true, data: { activeSessionId: 'other' } });
  await mount(true);
  await connected();
  expect(button('Move Live')).toBeDefined();
  await act(async () => voiceMediaBrowserState.reset());
  mocks.liveStatus.mockResolvedValue({ ok: true, data: { activeSessionId: 's' } });
  await connected();
  expect(button('Move Live')).toBeUndefined();
});

it('keeps ordinary rail activity screen-reader accessible and shows local interruption', async () => {
  const { VoiceActivityCard } = await vi.importActual<
    typeof import('../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceActivityCard')
  >('../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceActivityCard');
  const { voiceActivityView } = await vi.importActual<
    typeof import('../src/extensions/workspaces/sessions/(frontend)/fill/_lib/voiceActivityView')
  >('../src/extensions/workspaces/sessions/(frontend)/fill/_lib/voiceActivityView');
  const actions = { mute: vi.fn(), end: vi.fn(), interrupt: vi.fn() };
  const show = async (state: VoiceActivityCardProps['state'], pending = false, caption?: string) =>
    act(async () => root.render(createElement(VoiceActivityCard, { state, caption, actions, pending, error: null })));
  await show({ kind: 'daily', view: voiceActivityView('voice auto: listening'), signInHint: false });
  expect(container.querySelector('.sr-only [data-testid="voice-label"]')).toBeNull();
  expect(container.querySelector('[aria-live="polite"] [data-testid="voice-label"]')?.textContent).toBe('listening');
  expect(button('interrupt')).toBeUndefined();
  await click('mute');
  expect(actions.mute).toHaveBeenCalledOnce();
  await show({ kind: 'daily', view: voiceActivityView('voice auto: confirmation needed'), signInHint: false });
  expect(container.querySelector('.sr-only [data-testid="voice-label"]')).toBeNull();
  expect(container.textContent).toContain('needs confirmation');
  await show({ kind: 'live', interrupted: false });
  expect(container.querySelector('[data-voice-phase="realtime-connecting"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="voice-label"]')?.textContent).toBe('connecting live conversation');
  const realtime = { connection: 'connected' as const, listening: true, speaking: true, muted: false };
  await show({ kind: 'live', realtime, interrupted: false }, false, 'Where were we?');
  expect(container.querySelector('.sr-only[data-testid="voice-detail"]')).toBeNull();
  expect(container.querySelector('[data-testid="voice-detail"]')?.textContent).toBe('assistant speaking');
  expect(container.querySelector('[data-testid="voice-live-caption"]')?.textContent).toBe('Where were we?');
  await click('interrupt');
  expect(actions.interrupt).toHaveBeenCalledOnce();
  await show({ kind: 'live', realtime, interrupted: true }, true);
  expect(container.querySelector('[data-testid="voice-detail"]:not(.sr-only)')?.textContent).toContain('stay silent');
  expect(container.querySelector('[data-testid="voice-live-caption"]')).toBeNull();
  await click('End voice');
  expect(actions.end).not.toHaveBeenCalled();
});

it('starts Live once when the Voice switch asks and Live is the default', async () => {
  mocks.view.mockReturnValue({ mode: 'off' });
  mocks.liveStatus.mockResolvedValue({ ok: true, data: { state: 'disabled', signedIn: true } });
  await mount(true);
  await act(async () => expect(await requestDefaultLive('s')).toBe(true));
  expect(mocks.prepare).toHaveBeenCalledOnce();
  expect(mocks.control).toHaveBeenCalledExactlyOnceWith({
    body: { action: 'activate', mode: 'live', browser: { clientId: 'browser', connectionId: 'lease' } },
  });
});

it('settles the microphone question before the call starts', async () => {
  const inputs = ['built-in', 'phone'].map((deviceId) => ({
    deviceId,
    groupId: deviceId,
    label: deviceId,
    kind: 'audioinput',
  }));
  const mediaDevices = { enumerateDevices: async () => inputs, getUserMedia: async () => ({ getTracks: () => [] }) };
  const previous = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: mediaDevices });
  try {
    mocks.view.mockReturnValue({ mode: 'off' });
    mocks.liveStatus.mockResolvedValue({ ok: true, data: { state: 'disabled', signedIn: true } });
    await mount(true);
    await act(async () => expect(await requestDefaultLive('s')).toBe(true));
    await vi.waitFor(() => expect(voiceMicrophone.store.state.choice).toBeDefined());
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.control).not.toHaveBeenCalled();
    await act(async () => voiceMicrophone.store.state.choice!('built-in', false));
    await vi.waitFor(() => expect(mocks.control).toHaveBeenCalledOnce());
    expect(mocks.prepare).toHaveBeenCalledOnce();
  } finally {
    voiceMicrophone.reset();
    if (previous) Object.defineProperty(navigator, 'mediaDevices', previous);
    else Reflect.deleteProperty(navigator, 'mediaDevices');
  }
});

it('never opens the microphone for a request that is late or meant for another session', async () => {
  mocks.view.mockReturnValue({ mode: 'off' });
  voiceLiveStart.update(() => ({ sessionId: 's', at: Date.now() - 60_000 }));
  await mount(true);
  await act(async () => voiceLiveStart.update(() => ({ sessionId: 'other', at: Date.now() })));
  expect(mocks.liveStatus).not.toHaveBeenCalled();
  expect(mocks.prepare).not.toHaveBeenCalled();
  voiceLiveStart.reset();
});

it('leaves the Voice switch to Daily Work when that is the default', async () => {
  mocks.mode = 'legacy';
  await expect(requestDefaultLive('s')).resolves.toBe(false);
  expect(voiceLiveStart.store.state).toBeUndefined();
  mocks.mode = 'live';
});
