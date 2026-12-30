// @vitest-environment jsdom
import { createRequire } from 'node:module';

import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, createElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import { voiceMediaBrowserState } from '../src/extensions/workspaces/sessions/(frontend)/_lib/voiceMediaWakeStore';
import { VoiceComposerAction } from '../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceComposerAction';

const media = vi.hoisted(() => ({ start: vi.fn(), transcribe: vi.fn() }));
vi.mock('../src/extensions/workspaces/sessions/(frontend)/fill/_lib/manualBrowserRecorder', () => ({
  startManualBrowserRecording: media.start,
}));
vi.mock('../src/extensions/workspaces/sessions/(frontend)/fill/_lib/manualTranscriptionClient', () => ({
  transcribeManualRecording: media.transcribe,
}));

interface Host {
  querySelector(selector: string): {
    click(): void;
    textContent: string;
    getAttribute(name: string): string | null;
    hasAttribute(name: string): boolean;
  } | null;
}
const { createRoot } = createRequire(import.meta.url)('react-dom/client') as {
  createRoot(element: Host): { render(node: ReactNode): void; unmount(): void };
};

it('times one recording, discards without appending and only fills the draft after Stop', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  const host = (globalThis as unknown as { document: { createElement(tag: string): Host } }).document.createElement(
    'div',
  );
  const root = createRoot(host);
  const { props } = slotPropsFixture();
  props.registeredModes = ['voice-auto'];
  props.appendComposerDraft = vi.fn();
  const cancel = vi.fn();
  media.start.mockImplementation(() => {
    let stop: () => void;
    const result = new Promise((resolve) => {
      stop = () => resolve({ audio: new Blob(['audio']), durationMs: 1000 });
    });
    return { cancel, stop: () => stop(), result };
  });
  media.transcribe.mockResolvedValue('draft text');
  const toggle = () => host.querySelector('[data-testid="composer-voice-action"]')?.click();
  try {
    await act(async () => root.render(createElement(VoiceComposerAction, props)));
    await act(async () => toggle());
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(host.querySelector('[role="timer"]')?.textContent).toBe('0:02');
    await act(async () => host.querySelector('[aria-label="Discard recording"]')?.click());
    expect(cancel).toHaveBeenCalledOnce();
    expect(host.querySelector('[role="timer"]')).toBeNull();
    expect(media.transcribe).not.toHaveBeenCalled();
    expect(props.appendComposerDraft).not.toHaveBeenCalled();
    await act(async () => toggle());
    await act(async () => toggle());
    expect(media.transcribe).toHaveBeenCalledOnce();
    expect(props.appendComposerDraft).toHaveBeenCalledExactlyOnceWith('draft text');
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('shows local Live waveform and muted state, and a distinct remote Live pill elsewhere', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  voiceMediaBrowserState.reset();
  const host = (
    globalThis as unknown as {
      document: {
        createElement(tag: string): Host & {
          querySelector(s: string): (Element & { click(): void; textContent: string }) | null;
        };
      };
    }
  ).document.createElement('div');
  const root = createRoot(host);
  const { props } = slotPropsFixture();
  props.registeredModes = ['voice-auto'];
  props.sessionId = 'session-a';
  props.statuses = { 'po-voice': 'voice live: talking' };
  try {
    voiceMediaBrowserState.update(() => ({
      sessionId: null,
      phase: 'connected',
      realtime: {
        connection: 'connected',
        listening: true,
        speaking: false,
        muted: false,
      },
    }));
    await act(async () => root.render(createElement(VoiceComposerAction, props)));
    const activeBtn = host.querySelector('[data-testid="composer-voice-action"]');
    expect(activeBtn?.getAttribute('data-voice-mode')).toBe('live');
    expect(activeBtn?.hasAttribute('disabled')).toBe(true);
    expect(host.querySelector('[data-voice-wave="listening"]')).not.toBeNull();

    voiceMediaBrowserState.update(() => ({
      sessionId: null,
      phase: 'connected',
      realtime: {
        connection: 'connected',
        listening: false,
        speaking: false,
        muted: true,
      },
    }));
    await act(async () => root.render(createElement(VoiceComposerAction, props)));
    expect(host.querySelector('[data-voice-wave="muted"]')).not.toBeNull();

    await act(async () =>
      root.render(
        createElement(VoiceComposerAction, {
          ...props,
          sessionId: 'session-b',
          statuses: {},
        }),
      ),
    );
    const remoteBtn = host.querySelector('[data-testid="composer-voice-action"]');
    expect(remoteBtn?.getAttribute('data-voice-mode')).toBe('remote');
    expect(remoteBtn?.hasAttribute('disabled')).toBe(true);
    expect(remoteBtn?.textContent).toContain('Live elsewhere');
    expect(host.querySelector('[data-voice-wave]')).toBeNull();
  } finally {
    voiceMediaBrowserState.reset();
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
