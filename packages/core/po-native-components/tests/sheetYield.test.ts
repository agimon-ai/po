/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createContext, createElement, forwardRef, type ReactNode, useContext, useImperativeHandle } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type HostProps = {
  children?: ReactNode;
  onDismiss?: () => void;
  onChange?: (index: number) => void;
  footerComponent?: (props: object) => ReactNode;
};
const modal = vi.hoisted(() => ({
  cachedDismiss: undefined as (() => void) | undefined,
  change: undefined as ((index: number) => void) | undefined,
  present: vi.fn(),
  dismiss: vi.fn(),
  footers: [] as unknown[],
}));
vi.mock('react-native', () => ({
  Text: ({ children }: HostProps) => createElement('p', { role: 'alert' }, children),
  View: ({ children }: HostProps) => createElement('div', null, children),
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
  Keyboard: { dismiss: () => undefined },
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaInsetsContext: createContext(undefined) }));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => ({ cardEdge: () => ({}), rowEdge: () => ({}) }) },
  useUnistyles: () => ({ theme: { colors: {}, borderRadius: {} } }),
}));
vi.mock('@agimon-ai/po-theme', () => ({ withAlpha: () => 'transparent' }));
vi.mock('@agimon-ai/po-native-components/shell', async () => ({
  ...(await import('../src/components/NativeShellState')),
  ...(await import('../src/lib/insideSheet')),
}));
vi.mock('../src/icons/icons', () => ({
  AlertIcon: () => null,
  CheckIcon: () => null,
  ChevronDownIcon: () => null,
  ChevronRightIcon: () => null,
  WrenchIcon: () => null,
}));
vi.mock('../src/lib/haptics', () => ({ selectionTick: () => undefined }));
vi.mock('../src/components/Button', () => ({ Button: () => null }));
vi.mock('../src/components/Spinner', () => ({ Spinner: () => null }));
vi.mock('../src/components/StatusBadge', () => ({ STATUS_EDGE: {}, StatusBadge: () => null }));
vi.mock('@gorhom/bottom-sheet', () => ({
  BottomSheetBackdrop: () => null,
  BottomSheetModal: forwardRef<unknown, HostProps>(({ children, onDismiss, onChange, footerComponent }, ref) => {
    modal.cachedDismiss ??= onDismiss;
    modal.change = onChange;
    if (footerComponent) modal.footers.push(footerComponent);
    useImperativeHandle(ref, () => ({ present: modal.present, dismiss: modal.dismiss }), []);
    return createElement(
      'section',
      null,
      children,
      footerComponent ? createElement('footer', null, createElement(footerComponent, {})) : null,
    );
  }),
  BottomSheetFooter: ({ children }: HostProps) => createElement('div', null, children),
  BottomSheetScrollView: ({ children }: HostProps) => createElement('div', null, children),
}));

import {
  hasPresentedSheets,
  MessageItemContext,
  subscribePresentedSheets,
} from '@agimon-ai/po-native-components/shell';

import { DropdownMenu, DropdownMenuContent } from '../src/components/DropdownMenu';
import { MessageItem } from '../src/components/MessageItem';
import { SheetFrame, sheetsYielded, yieldSheets } from '../src/components/SheetFrame';

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(node: ReactNode): void; unmount(): void } } =
  await import(domClient);
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  modal.cachedDismiss = undefined;
  modal.change = undefined;
  modal.present.mockClear();
  modal.dismiss.mockClear();
  modal.footers = [];
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  yieldSheets(undefined);
});

const NOTE = 'Po needs your answer below.';
const notes = () => [...host.querySelectorAll('[role="alert"]')].map((node) => node.textContent);

async function renderSheets(sheets: { keep?: boolean; open?: boolean; onClose: () => void }[]) {
  await act(async () =>
    root.render(
      sheets.map((sheet, index) =>
        createElement(SheetFrame, { key: index, open: sheet.open ?? true, onClose: sheet.onClose, keep: sheet.keep }),
      ),
    ),
  );
}

it('closes clean sheets from the top and stops at the first kept one, noting it and those under it', async () => {
  const bottom = vi.fn();
  const kept = vi.fn();
  const top = vi.fn();
  await renderSheets([{ onClose: bottom }, { keep: true, onClose: kept }, { onClose: top }]);
  await act(async () => yieldSheets(NOTE));
  expect(top).toHaveBeenCalledOnce();
  expect(kept).not.toHaveBeenCalled();
  expect(bottom).not.toHaveBeenCalled();
  expect(notes()).toEqual([NOTE, NOTE]);
  expect(sheetsYielded()).toBe(true);

  await act(async () => yieldSheets(undefined));
  expect(notes()).toEqual([]);
  expect(sheetsYielded()).toBe(false);
});

it('forgets closed and unmounted sheets', async () => {
  const closed = vi.fn();
  const gone = vi.fn();
  await renderSheets([{ open: false, onClose: closed }, { onClose: gone }]);
  await renderSheets([{ open: false, onClose: closed }]);
  await act(async () => yieldSheets(NOTE));
  expect(closed).not.toHaveBeenCalled();
  expect(gone).not.toHaveBeenCalled();
});

it('keeps a closing sheet occluding until native dismissal, and notifies synchronously', async () => {
  const states: boolean[] = [];
  const unsubscribe = subscribePresentedSheets(() => states.push(hasPresentedSheets()));
  const onClose = vi.fn();
  try {
    await renderSheets([{ open: false, onClose }]);
    expect(hasPresentedSheets()).toBe(false);
    expect(states).toEqual([]);
    await renderSheets([{ onClose }]);
    expect(hasPresentedSheets()).toBe(true);
    expect(states).toEqual([true]);
    await renderSheets([{ onClose }]);
    expect(states).toEqual([true]);
    await renderSheets([{ open: false, onClose }]);
    expect(hasPresentedSheets()).toBe(true);
    expect(states).toEqual([true]);
    await act(async () => modal.cachedDismiss?.());
    expect(hasPresentedSheets()).toBe(false);
    expect(states).toEqual([true, false]);
    await act(async () => modal.cachedDismiss?.());
    expect(states).toEqual([true, false]);
    unsubscribe();
    await renderSheets([{ onClose }]);
    expect(hasPresentedSheets()).toBe(true);
    expect(states).toEqual([true, false]);
  } finally {
    unsubscribe();
  }
});

it('retains occlusion while another sheet remains and releases it on unmount', async () => {
  const states: boolean[] = [];
  const unsubscribe = subscribePresentedSheets(() => states.push(hasPresentedSheets()));
  const onClose = vi.fn();
  try {
    await renderSheets([{ onClose }, { onClose }]);
    expect(hasPresentedSheets()).toBe(true);
    expect(states).toEqual([true, true]);
    await renderSheets([{ onClose }]);
    expect(hasPresentedSheets()).toBe(true);
    expect(states).toEqual([true, true, true]);
    await renderSheets([]);
    expect(hasPresentedSheets()).toBe(false);
    expect(states).toEqual([true, true, true, false]);
  } finally {
    unsubscribe();
  }
});

it('shares sheet coordination across independently evaluated host UI modules', async () => {
  vi.resetModules();
  const { SheetFrame: HostSheetFrame } = await import('../src/components/SheetFrame');
  expect(HostSheetFrame).not.toBe(SheetFrame);
  const shellClose = vi.fn();
  const hostClose = vi.fn();
  await act(async () =>
    root.render([
      createElement(SheetFrame, { key: 'shell', open: true, onClose: shellClose }),
      createElement(HostSheetFrame, { key: 'host', open: true, onClose: hostClose }),
    ]),
  );
  await act(async () => yieldSheets(NOTE));
  expect(shellClose).toHaveBeenCalledOnce();
  expect(hostClose).toHaveBeenCalledOnce();
});

it('retains shell message context when downloaded tool content uses a second UI module', async () => {
  vi.resetModules();
  const { MessageItemBody: HostMessageBody, useMessageItem: useHostMessageItem } =
    await import('../src/components/MessageItem');
  function HostContent() {
    const host = useHostMessageItem();
    const shell = useContext(MessageItemContext);
    expect(host).toBe(shell);
    return createElement(HostMessageBody, null, `${host.tone}:${host.expanded}`);
  }
  await act(async () =>
    root.render(createElement(MessageItem, { tone: 'error', expanded: true }, createElement(HostContent))),
  );
  expect(host.textContent).toContain('error:true');
});

it.each([true, false])('uses current callbacks from a cached modal dismissal with open=%s', async (open) => {
  const oldClose = vi.fn();
  const oldDismiss = vi.fn();
  const onClose = vi.fn();
  const onDismiss = vi.fn();
  await act(async () =>
    root.render(createElement(SheetFrame, { open: true, onClose: oldClose, onDismiss: oldDismiss })),
  );
  const cached = modal.cachedDismiss!;
  await act(async () => root.render(createElement(SheetFrame, { open, onClose, onDismiss })));
  await act(async () => cached());
  expect(oldClose).not.toHaveBeenCalled();
  expect(oldDismiss).not.toHaveBeenCalled();
  expect(onClose).toHaveBeenCalledTimes(open ? 1 : 0);
  expect(onDismiss).toHaveBeenCalledOnce();
});

it('does not let an unmounted modal dismissal close a newly opened sheet', async () => {
  const onClose = vi.fn();
  await renderSheets([{ onClose }]);
  const dismissed = modal.cachedDismiss!;
  await renderSheets([]);
  await renderSheets([{ onClose }]);
  await act(async () => dismissed());
  expect(onClose).not.toHaveBeenCalled();
  expect(hasPresentedSheets()).toBe(true);
});

it('forwards native dropdown dismissal through the cached native modal callback to the latest consumer', async () => {
  const earlier = vi.fn();
  const latest = vi.fn();
  await act(async () =>
    root.render(
      createElement(DropdownMenu, { open: true }, createElement(DropdownMenuContent, { onDismiss: earlier })),
    ),
  );
  expect(modal.cachedDismiss).toBeTypeOf('function');
  await act(async () =>
    root.render(
      createElement(DropdownMenu, { open: false }, createElement(DropdownMenuContent, { onDismiss: latest })),
    ),
  );
  expect(earlier).not.toHaveBeenCalled();
  expect(latest).not.toHaveBeenCalled();
  await act(async () => modal.cachedDismiss?.());
  expect(earlier).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledOnce();
});

it('waits for native dismissal before reopening instead of closing the new request', async () => {
  const onClose = vi.fn();
  await renderSheets([{ onClose }]);
  expect(modal.present).toHaveBeenCalledTimes(1);
  await renderSheets([{ open: false, onClose }]);
  expect(modal.dismiss).toHaveBeenCalledTimes(1);
  await renderSheets([{ open: true, onClose }]);
  expect(modal.present).toHaveBeenCalledTimes(1);
  await act(async () => modal.cachedDismiss?.());
  expect(onClose).not.toHaveBeenCalled();
  expect(modal.present).toHaveBeenCalledTimes(2);
  expect(hasPresentedSheets()).toBe(true);
});

it('finishes a close requested before Gorhom has mounted its sheet', async () => {
  const onClose = vi.fn();
  await renderSheets([{ open: true, onClose }]);
  await renderSheets([{ open: false, onClose }]);
  await renderSheets([{ open: true, onClose }]);
  // Gorhom defers present to an animation frame. Its first dismiss may have no sheet to close.
  await act(async () => modal.change?.(0));
  expect(modal.dismiss).toHaveBeenCalledTimes(2);
  await act(async () => modal.cachedDismiss?.());
  expect(modal.present).toHaveBeenCalledTimes(2);
  expect(onClose).not.toHaveBeenCalled();
});

it('keeps one footer component while the footer content changes, so its fields never remount', async () => {
  const frame = (label: string) =>
    createElement(SheetFrame, { open: true, onClose: () => undefined, footer: createElement('b', null, label) });
  await act(async () => root.render(frame('Save')));
  await act(async () => root.render(frame('Saving')));

  expect(new Set(modal.footers).size).toBe(1);
  expect(host.querySelector('footer')?.textContent).toBe('Saving');
});
