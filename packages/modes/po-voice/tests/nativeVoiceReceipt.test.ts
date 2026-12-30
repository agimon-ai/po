// @vitest-environment jsdom
import { act, createElement, type ComponentType, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import type { VoiceReceipt } from '../src/types/voiceReceipt';

vi.mock('../src/extensions/workspaces/sessions/(frontend)/_lib/nativeVoiceController.native', () => ({
  nativeVoice: {
    store: { state: {}, subscribe: () => ({ unsubscribe: () => undefined }) },
    select: () => ({ live: 'connected' }),
  },
}));
vi.mock('@agimon-ai/po-native-components', () => {
  const box = ({ children }: { children: ReactNode }) => createElement('div', null, children);
  return {
    Sheet: box,
    SheetBody: box,
    SheetContent: box,
    SheetDescription: box,
    SheetTitle: box,
    SheetHeader: box,
    Button: ({ children, onPress, disabled }: { children: ReactNode; onPress: () => void; disabled: boolean }) =>
      createElement('button', { onClick: onPress, disabled }, children),
    ListRow: ({ title, onPress }: { title: string; onPress?: () => void }) =>
      createElement(onPress ? 'button' : 'div', { onClick: onPress }, title),
  };
});
vi.mock('react-native', () => ({
  Text: ({ children }: { children: ReactNode }) => createElement('span', null, children),
  View: ({ children }: { children: ReactNode }) => createElement('div', null, children),
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));

// Dynamic imports keep native components and DOM types out of the host typecheck.
const transport = '../src/extensions/workspaces/sessions/(frontend)/_lib/voiceReceipt.native';
const {
  voiceReceiptChannel,
}: { voiceReceiptChannel: { apply(id: string, receipt: VoiceReceipt): void; drop(id: string): void } } = await import(
  transport
);
const component = '../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceWave.native';
const { VoiceComposerRegion }: { VoiceComposerRegion: ComponentType<{ sessionId: string }> } = await import(component);
const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: unknown): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it('shows only the active session receipt and preserves the typed draft through replacement and clearing', async () => {
  const { document } = globalThis as unknown as {
    document: {
      createElement(tag: string): { textContent: string; childElementCount: number; lastChild: { value: string } };
    };
  };
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = async (sessionId: string) => {
    await act(async () => root.render(createElement(VoiceComposerRegion, { sessionId }, createElement('input'))));
  };
  await render('a');
  const input = host.lastChild;
  input.value = 'draft';
  const publish = async (revision: number, kind: VoiceReceipt['kind']) => {
    await act(async () => voiceReceiptChannel.apply('a', { registrationGeneration: 1, revision, kind }));
  };
  let revision = 0;
  for (const [kind, title] of [
    ['waiting_for_tool', 'Waiting for current tool'],
    ['queued', 'Queued'],
    ['transfer', 'Held for transfer'],
    ['approval', 'Waiting for approval'],
  ] as const) {
    await publish(++revision, kind);
    expect(host.childElementCount).toBe(2);
    expect(host.textContent.startsWith(title)).toBe(true);
    expect(host.lastChild).toBe(input);
  }
  await render('b');
  expect(host.textContent).toBe('');
  await render('a');
  expect(host.textContent).toContain('Waiting for approval');
  await publish(++revision, null);
  await publish(1, 'waiting_for_tool');
  expect(host.textContent).toBe('');
  expect(host.lastChild.value).toBe('draft');
  await act(async () => root.unmount());
  voiceReceiptChannel.drop('a');
});

it('keeps selection separate from moving and limits move now to Daily Work', async () => {
  const { document } = globalThis as unknown as {
    document: {
      createElement(tag: string): {
        textContent: string;
        querySelectorAll(selector: string): ArrayLike<{ click(): void; textContent: string }>;
      };
    };
  };
  const host = document.createElement('div');
  const root = createRoot(host);
  const ownership = '../src/extensions/workspaces/sessions/(frontend)/fill/_components/VoiceOwnershipView.native';
  const { VoiceMoveControls } = await import(ownership);
  const { VoiceTransferSheet } = await import(component);
  const device = { label: 'Phone', logicalDeviceId: 'phone', registrationId: 'phone' };
  const handoff = {
    devices: [device],
    selected: device,
    localDeviceId: 'phone',
    mode: 'dailyWork',
    select: vi.fn(),
    move: vi.fn(),
    moveNow: vi.fn(),
    cancel: vi.fn(),
    secondsLeft: 18,
  };
  const click = async (label: string) => {
    const button = Array.from(host.querySelectorAll('button')).find((row) => row.textContent === label);
    expect(button).toBeDefined();
    await act(async () => button?.click());
  };
  await act(async () => root.render(createElement(VoiceMoveControls, { handoff })));
  await click('Phone');
  expect(handoff.select).toHaveBeenCalledWith(device);
  expect(handoff.move).not.toHaveBeenCalled();
  await click('Move Daily Work here');
  expect(handoff.move).toHaveBeenCalledTimes(1);
  const transfer = { mode: 'dailyWork', phase: 'waiting', heldCount: 3, heldBytes: 12288 };
  await act(async () => root.render(createElement(VoiceTransferSheet, { handoff: { ...handoff, transfer } })));
  expect(host.textContent).toContain('Waiting for current tool');
  await click('Move now');
  expect(handoff.moveNow).toHaveBeenCalledTimes(1);
  await act(async () =>
    root.render(
      createElement(VoiceTransferSheet, {
        handoff: { ...handoff, transfer: { ...transfer, mode: 'live', phase: 'held' } },
      }),
    ),
  );
  expect(host.textContent).not.toContain('Move now');
  expect(host.textContent).toContain('3 of 16 requests held');
  expect(host.textContent).toContain('12 of 64 KiB used');
  await click('Cancel move');
  expect(handoff.cancel).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
});
