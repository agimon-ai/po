/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type HostProps = { children?: ReactNode; onPress?: () => void; accessibilityLabel?: string };
const calls = vi.hoisted(() => ({ frame: vi.fn() }));
vi.mock('react-native', () => ({
  View: ({ children }: HostProps) => createElement('div', null, children),
  Text: ({ children }: HostProps) => createElement('span', null, children),
  Pressable: ({ children, onPress }: HostProps) => createElement('button', { onClick: onPress }, children),
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({ useVariants: () => undefined }) } }));
vi.mock('../src/components/Button', () => ({
  Button: ({ children, onPress, accessibilityLabel }: HostProps) =>
    createElement('button', { onClick: onPress, 'aria-label': accessibilityLabel }, children),
}));
vi.mock('../src/icons/icons', () => ({ CloseIcon: () => null, CheckIcon: () => null }));
vi.mock('../src/lib/haptics', () => ({ selectionTick: () => undefined }));
vi.mock('../src/components/SheetFrame', () => ({
  SheetFrame: (props: { children?: ReactNode; open: boolean }) => {
    calls.frame(props);
    return null;
  },
}));

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem } from '../src/components/DropdownMenu';
import { Sheet, SheetClose, SheetContent, SheetHeader } from '../src/components/Sheet';

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(node: ReactNode): void; unmount(): void } } =
  await import(domClient);
let root: ReturnType<typeof createRoot>;
let portal: ReturnType<typeof createRoot>;
let surface: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  root = createRoot(document.createElement('div'));
  surface = document.createElement('div');
  portal = createRoot(surface);
});
afterEach(async () => {
  await act(async () => {
    root.unmount();
    portal.unmount();
  });
});

// Gorhom's portal renders its content under a separate host. Providers above the frame do not travel with it.
async function renderPortal(node: ReactNode) {
  await act(async () => root.render(node));
  await act(async () => portal.render(calls.frame.mock.lastCall![0].children as ReactNode));
}

it('keeps the controlled sheet close action inside detached portal content', async () => {
  const change = vi.fn();
  await renderPortal(
    createElement(
      Sheet,
      { open: true, onOpenChange: change },
      createElement(SheetContent, null, createElement(SheetHeader)),
    ),
  );
  expect(calls.frame.mock.lastCall![0]).not.toHaveProperty('footer');
  await act(async () => surface.querySelector('button')!.click());
  expect(change).toHaveBeenCalledExactlyOnceWith(false);
});

it('keeps a pinned footer close action inside the detached sheet context', async () => {
  const change = vi.fn();
  await act(async () =>
    root.render(
      createElement(
        Sheet,
        { open: true, onOpenChange: change },
        createElement(SheetContent, { footer: createElement(SheetClose, null, 'Cancel') }, 'Scrollable details'),
      ),
    ),
  );
  expect(calls.frame.mock.lastCall![0].scrollable).toBe(true);
  await act(async () => portal.render(calls.frame.mock.lastCall![0].footer as ReactNode));
  await act(async () => surface.querySelector('button')!.click());
  expect(change).toHaveBeenCalledExactlyOnceWith(false);
});

it('selects an action and closes an uncontrolled menu across the portal boundary', async () => {
  const select = vi.fn();
  await renderPortal(
    createElement(
      DropdownMenu,
      { defaultOpen: true },
      createElement(DropdownMenuContent, null, createElement(DropdownMenuItem, { onSelect: select }, 'Details')),
    ),
  );
  await act(async () => surface.querySelector('button')!.click());
  expect(select).toHaveBeenCalledOnce();
  expect(calls.frame.mock.lastCall![0].open).toBe(false);
});

it('forwards the native dismiss lifecycle separately from a request to close', async () => {
  const onDismiss = vi.fn();
  const onOpenChange = vi.fn();
  await act(async () =>
    root.render(
      createElement(Sheet, { open: true, onOpenChange }, createElement(SheetContent, { onDismiss }, 'Options')),
    ),
  );
  calls.frame.mock.lastCall![0].onDismiss();
  expect(onDismiss).toHaveBeenCalledOnce();
  expect(onOpenChange).not.toHaveBeenCalled();
});

it('forwards dismissible=false and onCloseAttempt to SheetFrame without calling onOpenChange', async () => {
  const onOpenChange = vi.fn();
  const onCloseAttempt = vi.fn();
  await renderPortal(
    createElement(
      Sheet,
      { open: true, onOpenChange },
      createElement(SheetContent, { dismissible: false, onCloseAttempt }, createElement('span', null, 'Dirty content')),
    ),
  );
  const frameProps = calls.frame.mock.lastCall![0];
  expect(frameProps.dismissible).toBe(false);
  expect(frameProps.onCloseAttempt).toBe(onCloseAttempt);
  frameProps.onCloseAttempt();
  expect(onCloseAttempt).toHaveBeenCalledOnce();
  expect(onOpenChange).not.toHaveBeenCalled();
});
