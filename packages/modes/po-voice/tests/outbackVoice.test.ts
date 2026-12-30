// @vitest-environment jsdom
import { createRequire } from 'node:module';

import { renderPlugin, slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import type { VoiceHandoff } from '../src/extensions/workspaces/sessions/(frontend)/_lib/voiceHandoff';
import {
  replySession,
  voiceMediaPageRuntime,
} from '../src/extensions/workspaces/sessions/(frontend)/_lib/voiceMediaWakeStore';
import {
  VoiceConfirmation,
  OutbackVoiceControls,
} from '../src/extensions/workspaces/sessions/(frontend)/fill/_components/OutbackVoiceControls';
import { VoiceActivityCard } from '../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceActivityCard';
import { OutbackVoice } from '../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceActivitySection';
import { voiceActivityView } from '../src/extensions/workspaces/sessions/(frontend)/fill/_lib/voiceActivityView';

function props(status = '') {
  const fixture = slotPropsFixture({ sessionId: 'one', statuses: { 'po-voice': status } }).props;
  fixture.registeredModes = ['voice-auto'];
  return fixture;
}
describe('Outback hands-free controls', () => {
  it('requires a target and autonomous mode, never renders dictation', () => {
    const manual = renderPlugin(OutbackVoice, props('voice: recording 0:03'));
    expect(manual.html).toContain('Hands-free voice');
    expect(manual.html).toContain('disabled');
    expect(manual.html).not.toContain('recording');
    for (const input of [
      { ...props(), sessionId: null },
      { ...props(), registeredModes: [] },
    ]) {
      const view = renderPlugin(OutbackVoice, input);
      expect(view.error).toBeUndefined();
      expect(view.html).toBe('');
    }
  });
  it('keeps muted Live marked as owned but allows browsing', () => {
    const { html, error } = renderPlugin(OutbackVoiceControls, {
      slot: props(),
      canUseLive: true,
      signInHint: false,
      start: vi.fn(),
      card: {
        state: {
          kind: 'live',
          interrupted: false,
          realtime: { connection: 'connected', listening: false, speaking: false, muted: true },
        },
        pending: false,
        actions: {},
        error: null,
      },
    });
    expect(error).toBeUndefined();
    expect(html).toContain('data-outback-voice-active="true"');
    expect(html).toContain('data-outback-voice-muted="true"');
  });
  it.each(['daily', 'live'] as const)('requests %s without starting capture', (mode) => {
    const view = renderPlugin(OutbackVoice, { ...props(), outbackVoiceMode: mode });
    expect(view.error).toBeUndefined();
    expect(view.html).toContain('data-voice-phase="idle"');
    expect(view.html).not.toContain('data-outback-voice-active');
    expect(view.html).toContain('aria-expanded="true"');
    const onStart = vi.fn();
    const confirmation = renderPlugin(VoiceConfirmation, {
      mode,
      destination: 'Research',
      canStart: true,
      onStart,
      onCancel: vi.fn(),
    });
    expect(confirmation.html).toContain('Research');
    expect(confirmation.html).toContain(mode === 'daily' ? 'sent automatically' : 'real time');
    expect(onStart).not.toHaveBeenCalled();
  });
  it.each([
    ['voice auto: listening', 'listening', 'mute'],
    ['voice auto: microphone muted', 'muted', 'unmute'],
    ['voice live: on', 'realtime-connecting', 'mute'],
  ])('keeps controls in the waveform menu for %s', (status, phase, mute) => {
    const { html, error } = renderPlugin(OutbackVoice, props(status));
    expect(error).toBeUndefined();
    expect(html).toContain('data-voice-phase="' + phase + '"');
    expect(html).not.toContain('aria-label="' + mute + '"');
    expect(html).toContain('data-outback-voice-active="true"');
    expect(html.includes('data-outback-voice-muted="true"')).toBe(phase === 'muted');
    expect(html).not.toContain('End voice');
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).not.toContain('Start Live');
  });
});

interface Host {
  textContent: string;
  querySelectorAll(selector: string): ArrayLike<{ textContent: string; click(): void }>;
}
const { createRoot } = createRequire(import.meta.url)('react-dom/client') as {
  createRoot(host: Host): { render(node: ReactNode): void; unmount(): void };
};

it('only starts the requested mode on explicit confirmation, not on cancel or playback', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const doc = (globalThis as unknown as { document: { createElement(tag: string): Host; body: Host } }).document;
  const root = createRoot(doc.createElement('div'));
  const start = vi.fn();
  const prepareReplies = vi.fn();
  voiceMediaPageRuntime.update(() => ({ prepareReplies, releaseReplies: vi.fn() }));
  const slot = props();
  slot.outbackVoiceSessionName = 'Research';
  slot.canInteract = true;
  slot.registeredModes = ['voice-auto'];
  slot.ownerLiveStatus = {
    authorization: 'interactive',
    connection: 'connected',
    freshness: 'live',
    authGeneration: '1',
  };
  const show = (mode: 'daily' | 'live') =>
    act(async () =>
      root.render(
        createElement(OutbackVoiceControls, {
          slot: { ...slot, outbackVoiceMode: mode },
          canUseLive: true,
          signInHint: false,
          start,
          card: { state: { kind: 'idle', view: voiceActivityView('') }, pending: false, actions: {}, error: null },
        }),
      ),
    );
  const click = (text: string) =>
    act(async () => {
      const button = Array.from(doc.body.querySelectorAll('button')).find((b) => b.textContent === text);
      expect(button).toBeDefined();
      button?.click();
    });
  try {
    expect(renderPlugin(OutbackVoice, slot).html.match(/<button/g)).toHaveLength(1);
    replySession.update(() => slot.sessionId!);
    expect(renderPlugin(OutbackVoice, slot).html).toContain('Mute spoken replies');
    replySession.reset();
    await show('daily');
    expect(doc.body.textContent).toContain('Daily Work with Research');
    expect(doc.body.textContent).toContain('sent automatically');
    await click('Cancel');
    await show('live');
    expect(start).not.toHaveBeenCalled();
    await click('Start Live');
    expect(start).toHaveBeenCalledExactlyOnceWith('live');
    expect(prepareReplies).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    replySession.reset();
    voiceMediaPageRuntime.reset();
    vi.unstubAllGlobals();
  }
});

it('shows a single receipt on daily work or device Live, never on conflicting ownership', () => {
  const card = {
    state: { kind: 'daily', view: voiceActivityView('voice auto: listening'), signInHint: false },
    actions: { mute: vi.fn(), end: vi.fn() },
    pending: false,
    error: null,
    receipt: 'waiting_for_tool',
  } as const;
  const daily = renderPlugin(VoiceActivityCard, card);
  expect(daily.html).toContain('listening');
  expect(daily.html).toContain('Waiting for current tool');
  const live = renderPlugin(VoiceActivityCard, {
    ...card,
    state: { kind: 'live', interrupted: false },
    ownership: { kind: 'deviceLive' },
  });
  expect(live.html.match(/Waiting for current tool/g)).toHaveLength(1);
  for (const kind of ['conflict', 'standby', 'stale'] as const) {
    const view = renderPlugin(VoiceActivityCard, { ...card, ownership: { kind } });
    expect(view.error).toBeUndefined();
    expect(view.html).not.toContain('Waiting for current tool');
  }
});

it('discloses only the current receipt without starting, muting or ending voice', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const doc = (globalThis as unknown as { document: { createElement(tag: string): Host } }).document;
  const host = doc.createElement('div');
  const root = createRoot(host);
  const control = vi.fn();
  const slot = props('voice auto: listening');
  slot.canInteract = true;
  slot.ownerLiveStatus = {
    authorization: 'interactive',
    connection: 'connected',
    freshness: 'live',
    authGeneration: '1',
  };
  const show = (receipt?: 'waiting_for_tool' | 'queued') =>
    act(async () =>
      root.render(
        createElement(OutbackVoiceControls, {
          slot,
          canUseLive: true,
          signInHint: false,
          start: control,
          card: {
            state: { kind: 'daily', view: voiceActivityView('voice auto: listening'), signInHint: false },
            actions: { mute: control, end: control },
            pending: false,
            error: null,
            receipt,
          },
        }),
      ),
    );
  const toggle = () => act(async () => host.querySelectorAll('[aria-label="Voice details"]')[0]!.click());
  try {
    await show('waiting_for_tool');
    expect(host.textContent).toContain('after the tool finishes');
    await toggle();
    expect(host.textContent).not.toContain('after the tool finishes');
    expect(host.textContent).toContain('Waiting for current tool');
    expect(host.textContent).toContain('listening');
    await show('queued');
    await toggle();
    expect(host.textContent).toContain('Queued for the next run');
    expect(host.textContent).not.toContain('Waiting for current tool');
    await show();
    expect(host.textContent).not.toContain('Queued');
    slot.canInteract = false;
    await show('waiting_for_tool');
    expect(host.textContent).not.toContain('Waiting for current tool');
    expect(control).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('keeps muted browsing and device selection separate from explicit moves and transfer decisions', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const doc = (globalThis as unknown as { document: { createElement(tag: string): Host; body: Host } }).document;
  const host = doc.createElement('div');
  const root = createRoot(host);
  const openSession = vi.fn();
  const select = vi.fn();
  const daily = vi.fn();
  const mute = vi.fn();
  const start = vi.fn();
  const live = vi.fn();
  const cancel = vi.fn();
  const moveNow = vi.fn();
  const slot = {
    ...props(),
    canInteract: true,
    openSession,
    ownerLiveStatus: {
      authorization: 'interactive',
      connection: 'connected',
      freshness: 'live',
      authGeneration: '1',
    } as const,
    listSessions: () => ['Ridge', 'Grove'].map((name) => ({ id: name, name, detail: '', state: 'idle' as const })),
  };
  const devices = ['Studio Mac', 'My iPhone'].map((label, index) => ({
    label,
    registrationId: 'r' + index,
    registrationGeneration: 1,
    deviceCatalogRevision: 'rev',
    logicalDeviceId: 'd' + index,
  }));
  const base = {
    sourceLabel: 'Ridge',
    targetLabel: 'Harbour',
    sourceSessionId: 'Ridge',
    mode: 'dailyWork',
    localDeviceId: 'd0',
    devices,
    selected: devices[1],
    select,
    secondsLeft: 12,
    pending: false,
  } as const;
  const show = (handoff: VoiceHandoff) =>
    act(async () =>
      root.render(
        createElement(OutbackVoiceControls, {
          slot,
          canUseLive: true,
          signInHint: false,
          start,
          card: {
            state: { kind: 'daily-elsewhere' },
            actions: { mute, moveDailyWorkHere: daily, routeLiveHere: live },
            pending: false,
            error: null,
            handoff,
          },
        }),
      ),
    );
  const click = (text: string) =>
    act(async () => {
      const control = Array.from(doc.body.querySelectorAll('button')).find((button) =>
        button.textContent.startsWith(text),
      );
      expect(control).toBeDefined();
      control?.click();
    });
  try {
    await show({ ...base, muted: true });
    await act(async () => host.querySelectorAll('[aria-label="Hands-free voice"]')[0]!.click());
    expect(doc.body.textContent).toContain('Switching sessions keeps voice in Ridge on Studio Mac.');
    await click('Grove');
    expect(openSession).toHaveBeenCalledExactlyOnceWith('Grove');
    await act(async () => host.querySelectorAll('[aria-label="Hands-free voice"]')[0]!.click());
    await act(async () =>
      Array.from(host.querySelectorAll('button'))
        .find((b) => b.textContent === 'Move voice here')!
        .click(),
    );
    expect(doc.body.textContent).toContain('Move voice to Harbour');
    expect(select).not.toHaveBeenCalled();
    await click('Studio Mac');
    expect(mute).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(select).toHaveBeenCalledExactlyOnceWith(devices[0]);
    expect(daily).not.toHaveBeenCalled();
    expect(live).not.toHaveBeenCalled();
    await click('Move Daily Work to My iPhone');
    await click('Route Live to My iPhone');
    expect(daily).toHaveBeenCalledTimes(1);
    expect(live).toHaveBeenCalledTimes(1);
    const transfer = {
      transferId: 't',
      mode: 'dailyWork',
      sourceSessionId: 'Ridge',
      targetSessionId: 'Harbour',
      targetDeviceId: 'd1',
      deadlineMs: 12000,
      heldCount: 1,
      phase: 'waiting',
      terminalOutcome: null,
    } as const;
    await show({ ...base, transfer, cancel, moveNow });
    expect(doc.body.textContent).toContain('12 seconds left');
    await click('Cancel');
    await click('Move now');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(moveNow).toHaveBeenCalledTimes(1);
    await show({ ...base, transfer: { ...transfer, mode: 'live', phase: 'held', heldCount: 3, heldBytes: 8192 } });
    expect(doc.body.textContent).toContain('3 of 16 requests held');
    expect(doc.body.textContent).toContain('8 of 64 KiB used');
    expect(doc.body.textContent).not.toContain('Move now');
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
