// @vitest-environment jsdom
import { act, createElement, type ComponentType, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

const renders = vi.hoisted(() => ({ button: vi.fn(), clock: vi.fn() }));
vi.mock('@agimon-ai/po-native-components', async () => {
  const { useEffect, useRef } = await import('react');
  return {
    Button: ({ children }: { children?: import('react').ReactNode }) => {
      renders.button();
      return createElement('button', null, children);
    },
    Dot: () => null,
    fontOf: (font: string) => font,
    MicIcon: () => null,
    StopIcon: () => null,
    Spinner: () => null,
    // Stands in for the shell's clock (tested in po-native-components): it writes its text node, never renders.
    LiveDuration: ({ clock }: { clock: (now: number) => { text: string; nextMs?: number } }) => {
      renders.clock();
      const ref = useRef<{ textContent: string | null }>(null);
      useEffect(() => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const tick = () => {
          const reading = clock(Date.now());
          if (ref.current) ref.current.textContent = reading.text;
          if (reading.nextMs !== undefined) timer = setTimeout(tick, reading.nextMs);
        };
        tick();
        return () => clearTimeout(timer);
      }, [clock]);
      return createElement('span', { ref });
    },
  };
});
vi.mock('react-native', () => ({ Text: 'span', View: 'div' }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('../src/extensions/workspaces/sessions/(frontend)/_lib/nativeVoiceController.native', () => ({
  nativeVoice: {
    store: { state: {}, subscribe: () => ({ unsubscribe: () => undefined }) },
    select: () => voice,
  },
}));
const voice = { active: true, mode: 'manual' };
// Dynamic imports keep this native fixture out of the host-only typecheck graph.
const component = '../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceComposerMic.native';
const { VoiceMicView }: { VoiceMicView: ComponentType<{ state: 'recording' | 'idle'; startedAt?: number }> } =
  await import(component);
const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: unknown): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => vi.useRealTimers());

it('ticks only the recording text, including connecting time, and stops when recording ends', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  const { document } = globalThis as unknown as {
    document: { createElement(tag: string): { textContent: string | null } };
  };
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => root.render(createElement(VoiceMicView, { state: 'recording', startedAt: 8000 })));
  expect(host.textContent).toBe('0:02');
  const buttons = renders.button.mock.calls.length;
  const clocks = renders.clock.mock.calls.length;
  await act(async () => {
    vi.advanceTimersByTime(60_000);
  });
  expect(host.textContent).toBe('1:02');
  expect(renders.button).toHaveBeenCalledTimes(buttons);
  expect(renders.clock).toHaveBeenCalledTimes(clocks);
  await act(async () => root.render(createElement(VoiceMicView, { state: 'idle' })));
  expect(vi.getTimerCount()).toBe(0);
  await act(async () => root.unmount());
});
