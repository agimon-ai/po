// @vitest-environment jsdom
import { t } from '@agimon-ai/po-core/web';
import { act, createElement, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { BrowserActivitySection } from '../../src/extensions/workspaces/sessions/(frontend)/_components/BrowserActivitySection';
import {
  BrowsersPanelView,
  FramePlaceholder,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/BrowsersPanelView';
import { identityClock, toIdentityView } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/browseView';
import { BrowserActivityFill } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/BrowserActivityFill';

const { activity, renders } = vi.hoisted(() => ({
  renders: vi.fn(),
  activity: {
    identities: [
      {
        id: 'browser',
        name: 'Browser',
        state: 'idle' as const,
        window: 'headed' as const,
        lastUsedAt: 1_800_000_000_000 - 4 * 60_000,
        tabs: [],
      },
    ],
    hidden: [],
  },
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/browseActivityStore', () => ({
  useBrowseActivity: () => {
    renders();
    return activity;
  },
  closeBrowse: vi.fn(),
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_components/BrowserLivePanel', () => ({
  browserLiveTab: vi.fn(),
}));

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it('ages last-used text for ten idle minutes without re-rendering the fill, then disposes the clock', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () =>
    root.render(createElement(BrowserActivityFill, {} as Parameters<typeof BrowserActivityFill>[0])),
  );
  expect(host.textContent).toContain('Open and waiting, used 4 min ago');
  const text = Array.from(host.querySelectorAll('span')).find(
    (span) => span.firstChild?.nodeType === Node.TEXT_NODE && span.textContent === 'Open and waiting, used 4 min ago',
  )?.firstChild;
  await act(async () => {
    vi.advanceTimersByTime(10 * 60_000);
  });
  expect(text?.nodeValue).toBe('Open and waiting, used 14 min ago');
  expect(host.textContent).toContain('Open and waiting, used 14 min ago');
  expect(renders).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
  expect(vi.getTimerCount()).toBe(0);
});

it('retains the epoch and unchanged age copy across minute, hour and day boundaries', () => {
  const at = activity.identities[0]!.lastUsedAt;
  const identity = toIdentityView(
    t,
    {
      ...activity.identities[0]!,
      state: 'asleep',
      tabs: [{ id: 'tab', title: 'Inbox', url: 'https://mail.test', current: false, lastAccessedAt: at }],
    },
    at,
  );
  expect(identity.lastUsedAt).toBe(at);
  for (const [elapsed, age] of [
    [0, 'just now'],
    [60_000, '1 min ago'],
    [3_600_000, '1 h ago'],
    [86_400_000, '1 d ago'],
  ] as const) {
    expect(identityClock(t, identity, at + elapsed).text).toBe(`Asleep ${age}, keeps Inbox`);
  }
  expect(identityClock(t, identity, at + 59_999).nextMs).toBe(1);
  expect(identityClock(t, { ...identity, state: 'active' }, at)).toEqual({ text: 'Working' });
});

it('translates only the generated temporary name, not saved profile names', () => {
  const translate: typeof t = (key, fallback) => (key === 'browse.ui.temporaryBrowser' ? '临时浏览器' : fallback);
  const identity = { ...activity.identities[0]!, name: 'Temporary browser' };
  expect(toIdentityView(translate, { ...identity, profile: false }).name).toBe('临时浏览器');
  expect(toIdentityView(translate, { ...identity, profile: true }).name).toBe('Temporary browser');
});
it('shows a loading state until the first list, then the empty state', async () => {
  const container = document.createElement('div');
  const root = createRoot(container);
  const render = (children: ReactNode) => act(() => root.render(children));
  render(createElement(BrowserActivitySection, { identities: [], loading: true }));
  expect(container.querySelector('[role="status"]')?.textContent).toContain('Loading browsers');
  expect(container.textContent).not.toContain('No browser yet');
  render(createElement(BrowserActivitySection, { identities: [] }));
  expect(container.querySelector('[role="status"]')).toBeNull();
  expect(container.textContent).toContain('No browser yet');
  render(createElement(BrowsersPanelView, { identities: [], loading: true }));
  expect(container.querySelector('[role="status"]')?.textContent).toContain('Loading browsers');
  render(createElement(BrowsersPanelView, { identities: [] }));
  expect(container.querySelector('[role="status"]')).toBeNull();
  expect(container.textContent).toContain('No browser yet');
  act(() => root.unmount());
});

const inbox = { id: 'inbox', title: 'Inbox', url: 'https://mail.test/', current: true };
const workView = {
  id: 'work',
  name: 'Work',
  state: 'active',
  window: 'headed',
  lastUsed: 'just now',
  tabs: [inbox],
} satisfies Parameters<typeof BrowsersPanelView>[0]['identities'][number];

it('opens browser settings, says what an action did, and admits a stalled preview', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const onOpenSettings = vi.fn();
  try {
    act(() => root.render(createElement(BrowsersPanelView, { identities: [], onOpenSettings })));
    act(() => [...host.querySelectorAll('button')].find((item) => item.textContent === 'Browser settings')!.click());
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    act(() =>
      root.render(
        createElement(BrowsersPanelView, {
          identities: [workView],
          onOpenSettings,
          tabNotice: { inbox: 'URL copied' },
          renderFrame: () => createElement(FramePlaceholder, { unavailable: true }),
        }),
      ),
    );
    act(() => [...host.querySelectorAll('button')].find((item) => item.textContent === 'Browser settings')!.click());
    expect(onOpenSettings).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[role="status"]')?.textContent).toBe('URL copied');
    expect(host.textContent).toContain('Preview unavailable');
  } finally {
    act(() => root.unmount());
  }
});

it('opens and closes live tabs in the dock and can wake sleeping tabs', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const onOpenTab = vi.fn();
  const onCloseTab = vi.fn();
  const onCloseAsleep = vi.fn();
  const onWakeBrowser = vi.fn();
  const click = (selector: string) => act(() => host.querySelector<HTMLElement>(selector)!.click());
  try {
    act(() =>
      root.render(
        createElement(BrowserActivitySection, {
          identities: [
            workView,
            { ...workView, id: 'sleeping', name: 'Sleeping', state: 'asleep' },
            { ...workView, id: 'other', state: 'asleep', tabs: [] },
          ],
          onOpenTab,
          onCloseTab,
          onCloseAsleep,
          onWakeBrowser,
          error: 'Could not close',
        }),
      ),
    );
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Could not close');
    expect(host.querySelector('[aria-current="true"]')?.textContent).toContain('Po is here');
    click('[data-testid="activity-browser-tab-inbox"]');
    click('[aria-label="Close tab Inbox"]');
    expect(onOpenTab).toHaveBeenCalledExactlyOnceWith('work', 'inbox');
    expect(onCloseTab).toHaveBeenCalledExactlyOnceWith('work', 'inbox');
    click('[title="Sleeping"]');
    const sleeping = host.querySelector('[data-testid="activity-browser-sleeping"]')!;
    expect(sleeping.textContent).toContain('Inbox');
    click('[aria-label="Wake tab Inbox"]');
    expect(onWakeBrowser).toHaveBeenCalledExactlyOnceWith('sleeping');
    expect(sleeping.querySelector('[title="Watch this tab live"]')).toBeNull();
    act(() =>
      Array.from(host.querySelectorAll('button'))
        .find((b) => b.textContent === 'Close 2 asleep browsers')!
        .click(),
    );
    expect(onCloseAsleep).toHaveBeenCalledExactlyOnceWith(['sleeping', 'other']);
  } finally {
    act(() => root.unmount());
  }
});

it('shows live cards with keyboard activation, sleeping titles, and pending actions', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const onWatch = vi.fn();
  try {
    act(() =>
      root.render(
        createElement(BrowsersPanelView, {
          identities: [
            workView,
            { ...workView, id: 'sleeping', state: 'asleep' },
            { ...workView, id: 'busy', name: 'Busy', state: 'idle', window: 'headless', tabs: [] },
            { ...workView, id: 'crashed', name: 'Crashed', state: 'crashed', tabs: [] },
          ],
          busy: { busy: 'Waking up' },
          error: 'Could not reopen',
          onWatch,
        }),
      ),
    );
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Could not reopen');
    expect(host.textContent).toContain('Waking up · No window');
    expect(host.querySelector('[aria-label="Manage Busy"]')).toBeNull();
    expect(host.querySelector('[aria-label="Manage Crashed"]')).toBeNull();
    const card = host.querySelector<HTMLElement>('[title="Watch this tab live"]')!;
    expect(card.textContent).toContain('Po is here');
    expect(card.textContent).toContain('Waiting for the first frame');
    expect(host.querySelectorAll('[title="Watch this tab live"]')).toHaveLength(1);
    const key = (key: string, target: Element = card) =>
      act(() => target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));
    await key('ArrowDown');
    await key('Enter', card.querySelector('span')!);
    expect(onWatch).not.toHaveBeenCalled();
    await key('Enter');
    await key(' ');
    act(() => card.click());
    expect(onWatch.mock.calls).toEqual(Array.from({ length: 3 }, () => ['work', 'inbox']));
  } finally {
    act(() => root.unmount());
  }
});

it.each([
  { window: 'headed', canShowWindow: true, action: 'Hide window', next: 'headless' },
  { window: 'headless', canShowWindow: true, action: 'Show window', next: 'headed' },
  { window: 'headless', canShowWindow: false, action: 'Put to sleep', next: undefined },
] as const)('offers $action for a $window profile on this host', ({ window, canShowWindow, action, next }) => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const onToggleWindow = vi.fn();
  const onSleep = vi.fn();
  try {
    act(() =>
      root.render(
        createElement(BrowsersPanelView, {
          identities: [{ ...workView, window }],
          openMenu: 'identity:work',
          canShowWindow,
          onToggleWindow,
          onSleep,
        }),
      ),
    );
    const items = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    expect(items.map((item) => item.textContent)).toEqual(
      canShowWindow ? [action, 'Put to sleep', 'Close browser'] : ['Put to sleep', 'Close browser'],
    );
    act(() => items.find((item) => item.textContent === action)!.click());
    if (next) {
      expect(onToggleWindow).toHaveBeenCalledExactlyOnceWith('work', next);
      expect(onSleep).not.toHaveBeenCalled();
    } else {
      expect(onSleep).toHaveBeenCalledExactlyOnceWith('work');
      expect(onToggleWindow).not.toHaveBeenCalled();
    }
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it.each([
  { state: 'asleep', profile: true, expected: ['Wake up', 'Close browser'], action: 'Wake up' },
  { state: 'active', profile: false, expected: ['Close browser'], action: 'Close browser' },
] as const)(
  'limits profile actions for a $state browser with profile=$profile',
  ({ state, profile, expected, action }) => {
    const host = document.body.appendChild(document.createElement('div'));
    const root = createRoot(host);
    const onWake = vi.fn();
    const onCloseBrowser = vi.fn();
    try {
      act(() =>
        root.render(
          createElement(BrowsersPanelView, {
            identities: [{ ...workView, state, profile }],
            openMenu: 'identity:work',
            onWake,
            onCloseBrowser,
          }),
        ),
      );
      const items = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
      expect(items.map((item) => item.textContent)).toEqual(expected);
      act(() => items.find((item) => item.textContent === action)!.click());
      expect(profile ? onWake : onCloseBrowser).toHaveBeenCalledExactlyOnceWith('work');
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  },
);

it.each([
  { state: 'idle', expected: ['Snapshot to Author', 'Copy URL', 'Close tab'] },
  { state: 'asleep', expected: ['Copy URL'] },
] as const)('limits tab actions while the browser is $state', ({ state, expected }) => {
  const root = createRoot(document.createElement('div'));
  const onSnapshot = vi.fn();
  const onCopyUrl = vi.fn();
  try {
    act(() =>
      root.render(
        createElement(BrowsersPanelView, {
          identities: [{ ...workView, state }],
          openMenu: 'tab:inbox',
          onSnapshot,
          onCopyUrl,
          renderFrame: () => 'Latest frame',
        }),
      ),
    );
    const items = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    expect(items.map((item) => item.textContent)).toEqual(expected);
    const action = state === 'idle' ? 'Snapshot to Author' : 'Copy URL';
    act(() => items.find((item) => item.textContent === action)!.click());
    if (state === 'idle') expect(onSnapshot).toHaveBeenCalledExactlyOnceWith('work', 'inbox');
    else expect(onCopyUrl).toHaveBeenCalledExactlyOnceWith(inbox.url, inbox.id);
  } finally {
    act(() => root.unmount());
  }
});

it('shows a background tab without current-page or close controls in a read-only dock', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        createElement(BrowserActivitySection, {
          identities: [{ ...workView, state: 'idle', tabs: [{ ...inbox, current: false }] }],
        }),
      ),
    );
    const browser = host.querySelector<HTMLElement>('button[title="Work"]')!;
    expect(browser.getAttribute('aria-expanded')).toBe('false');
    act(() => browser.click());
    const tab = host.querySelector('[data-testid="activity-browser-tab-inbox"]');
    expect(tab?.textContent).toContain('mail.test');
    expect(tab?.hasAttribute('aria-current')).toBe(false);
    expect(host.textContent).not.toContain('Po is here');
    expect(host.querySelector('[aria-label="Close tab Inbox"]')).toBeNull();
  } finally {
    act(() => root.unmount());
  }
});

it('reports a stale or failed browser inventory before loading and empty states', () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() =>
      root.render(
        createElement(BrowserActivitySection, { identities: [], stale: true, loading: true, error: 'Could not close' }),
      ),
    );
    expect(host.textContent).toContain('Not updating');
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Could not close');
    expect(host.textContent).not.toMatch(/No browser yet|Loading browsers/);
  } finally {
    act(() => root.unmount());
  }
});
