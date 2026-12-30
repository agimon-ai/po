// @vitest-environment jsdom
import { t } from '@agimon-ai/po-core/web';
import { act, createElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

import { ACTIVE_IDENTITY } from '../../src/extensions/workspaces/sessions/(frontend)/_components/browser.fixture';
import { BrowserLiveView } from '../../src/extensions/workspaces/sessions/(frontend)/_components/BrowserLiveView';
import {
  framePoint,
  interactRefusal,
  keyAction,
  useTakeover,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/browseLive';
import type { BrowseInteractAction, BrowseInteractState } from '../../src/types/webBrowseActivity';

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it('maps a point on the fitted frame to the page, and nothing in the letterbox', () => {
  // A 1000x500 page in a 400x400 box: 400x200, pinned to the top on web, centred on native.
  const box = { width: 400, height: 400 };
  const page = { width: 1000, height: 500 };
  expect(framePoint(box, page, { x: 200, y: 100 }, 'top')).toEqual({ x: 0.5, y: 0.5 });
  expect(framePoint(box, page, { x: 200, y: 300 }, 'top')).toBeUndefined();
  expect(framePoint(box, page, { x: 200, y: 200 }, 'center')).toEqual({ x: 0.5, y: 0.5 });
  expect(framePoint(box, page, { x: 200, y: 50 }, 'center')).toBeUndefined();
  expect(framePoint(box, { width: 0, height: 0 }, { x: 1, y: 1 }, 'top')).toBeUndefined();
});

it('types characters, presses named keys, and leaves shortcuts and Shift+Tab to the browser', () => {
  expect(keyAction({ key: 'a' })).toEqual({ kind: 'type', text: 'a' });
  expect(keyAction({ key: 'Enter' })).toEqual({ kind: 'key', key: 'Enter' });
  expect(keyAction({ key: 'Tab' })).toEqual({ kind: 'key', key: 'Tab' });
  expect(keyAction({ key: 'c', metaKey: true })).toBeUndefined();
  expect(keyAction({ key: 'c', ctrlKey: true })).toBeUndefined();
  expect(keyAction({ key: 'Shift', shiftKey: true })).toBeUndefined();
  expect(keyAction({ key: 'Tab', shiftKey: true })).toBeUndefined();
});

it('ends control for closed, extension and locked tabs, and keeps it after a transport failure', () => {
  expect(interactRefusal(t, 'ok')).toBeUndefined();
  expect(interactRefusal(t, 'invalid')).toBeUndefined();
  for (const state of ['closed', 'unsupported', 'locked'] as const)
    expect(interactRefusal(t, state)?.release).toBe(true);
  expect(interactRefusal(t, 'error')).toEqual({
    release: false,
    message: 'Po could not reach the page. Try again.',
  });
});

it('sends inputs in order while in control and lets go when the page refuses', async () => {
  const sent: BrowseInteractAction[] = [];
  const replies: BrowseInteractState[] = ['ok', 'locked'];
  const interact = vi.fn(async (action: BrowseInteractAction) => {
    sent.push(action);
    return replies.shift() ?? 'ok';
  });
  let takeover: ReturnType<typeof useTakeover> | undefined;
  function Probe() {
    takeover = useTakeover(t, interact, true);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(Probe)));
  // View only until the person takes control: nothing is sent.
  await act(async () => takeover?.onAction({ kind: 'reload' }));
  expect(interact).not.toHaveBeenCalled();
  await act(async () => takeover?.onToggle?.());
  expect(takeover?.control).toBe(true);
  await act(async () => {
    takeover?.onAction({ kind: 'type', text: 'h' });
    takeover?.onAction({ kind: 'type', text: 'i' });
    // Queued after the refusal, so it is dropped.
    takeover?.onAction({ kind: 'key', key: 'Enter' });
  });
  expect(sent).toEqual([
    { kind: 'type', text: 'h' },
    { kind: 'type', text: 'i' },
  ]);
  expect(takeover?.control).toBe(false);
  expect(takeover?.notice).toContain('password or code');
  await act(async () => root.unmount());
});

it('drives the page from the live view: nav, click, double click, batched wheel, keys, paste and the type bar', async () => {
  vi.useFakeTimers();
  const sent: BrowseInteractAction[] = [];
  const onToggle = vi.fn();
  const onSnapshot = vi.fn();
  // requestSubmit requires a connected form in jsdom, just as it does in a browser.
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  const tab = ACTIVE_IDENTITY.tabs[0]!;
  await act(async () =>
    root.render(
      createElement(BrowserLiveView, {
        identity: ACTIVE_IDENTITY,
        tab,
        frameSrc: 'data:image/png;base64,AA==',
        control: true,
        onToggleControl: onToggle,
        onAction: (action: BrowseInteractAction) => sent.push(action),
        snapshot: { error: 'Snapshot failed' },
        onSnapshot,
        controlNotice: 'Notice here',
      }),
    ),
  );
  const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
  const img = container.querySelector('img')!;
  Object.defineProperties(img, { naturalWidth: { value: 1000 }, naturalHeight: { value: 500 } });
  img.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    width: 400,
    height: 400,
    right: 400,
    bottom: 400,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  expect(q('browser-live-control').getAttribute('aria-pressed')).toBe('true');
  expect(q('browser-live-footer').textContent).toBe('Notice here');
  expect(container.querySelector('[role="alert"]')?.textContent).toBe('Snapshot failed');
  await act(async () => {
    q('browser-live-control').click();
    q('browser-live-snapshot').click();
    for (const kind of ['back', 'forward', 'reload']) q(`browser-live-${kind}`).click();
  });
  expect(onToggle).toHaveBeenCalledOnce();
  expect(onSnapshot).toHaveBeenCalledOnce();
  const surface = q('browser-live-surface');
  await act(async () => {
    surface.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 200, clientY: 100, detail: 1 }));
    surface.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 200, clientY: 100, detail: 2 }));
    // In the letterbox: nothing is sent.
    surface.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 200, clientY: 300, detail: 1 }));
    surface.dispatchEvent(new WheelEvent('wheel', { bubbles: true, clientX: 200, clientY: 100, deltaY: 40 }));
    surface.dispatchEvent(new WheelEvent('wheel', { bubbles: true, clientX: 200, clientY: 100, deltaY: 9000 }));
    vi.advanceTimersByTime(100);
    surface.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));
    surface.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'c', metaKey: true }));
    const paste = new Event('paste', { bubbles: true });
    Object.assign(paste, { clipboardData: { getData: () => 'pasted' } });
    surface.dispatchEvent(paste);
  });
  const field = q('browser-live-type') as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'hi');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => field.form!.requestSubmit());
  expect(sent).toEqual([
    { kind: 'back' },
    { kind: 'forward' },
    { kind: 'reload' },
    { kind: 'click', x: 0.5, y: 0.5 },
    { kind: 'dblclick', x: 0.5, y: 0.5 },
    { kind: 'wheel', x: 0.5, y: 0.5, deltaX: 0, deltaY: 5000 },
    { kind: 'key', key: 'Enter' },
    { kind: 'type', text: 'pasted' },
    { kind: 'type', text: 'hi' },
    { kind: 'key', key: 'Enter' },
  ]);
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

it('stays view only and shows the way back when the page is not current', async () => {
  const onWake = vi.fn();
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(BrowserLiveView, {
        identity: ACTIVE_IDENTITY,
        tab: { ...ACTIVE_IDENTITY.tabs[0]!, url: 'http://example.test' },
        notCurrent: { cause: 'asleep' },
        onWake,
      }),
    ),
  );
  expect(container.querySelector('[data-testid="browser-live-not-current"]')?.getAttribute('data-cause')).toBe(
    'asleep',
  );
  expect(container.querySelector('[data-testid="browser-live-surface"]')).toBeNull();
  expect(container.textContent).toContain('View only');
  await act(async () => container.querySelector<HTMLElement>('[data-testid="browser-live-wake"]')!.click());
  expect(onWake).toHaveBeenCalledOnce();
  await act(async () => root.unmount());
});
