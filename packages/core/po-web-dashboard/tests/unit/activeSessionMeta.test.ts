// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, 'data-testid': testId }: { children?: import('react').ReactNode; 'data-testid'?: string }) =>
    createElement('a', { 'data-testid': testId }, children),
  useNavigate: () => vi.fn(),
}));
vi.mock('../../src/web/stores/sessionStore', async (original) => ({
  ...(await original<typeof import('../../src/web/stores/sessionStore')>()),
  renameSession: vi.fn(),
}));

import type { SessionSummary } from '../../src/types/hub';
import { TopBar } from '../../src/web/features/status/TopBar';
import {
  applySessionInteractions,
  resetSessions,
  sessionsStore,
  useActiveSessionMeta,
} from '../../src/web/stores/sessionsStore';
import { renameSession } from '../../src/web/stores/sessionStore';

afterEach(() => resetSessions());

function focus(summary: Partial<SessionSummary>): void {
  sessionsStore.setState((state) => ({
    ...state,
    activeId: 'focused',
    byId: {
      ...state.byId,
      focused: {
        summary: {
          id: 'focused',
          name: 'Focused',
          updatedAt: '2026-10-24T00:00:00.000Z',
          ...summary,
        } as SessionSummary,
        canInteract: true,
        attach: 'attached',
        reason: '',
        replayed: 0,
        dropped: 0,
      },
    },
  }));
}

it("ignores the focused session's updatedAt-only bump, as the rail does", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const rendered = vi.fn();
  function View(): null {
    rendered(useActiveSessionMeta()?.summary.name);
    return null;
  }
  focus({});
  const root = createRoot(document.createElement('div'));
  try {
    await act(async () => root.render(createElement(View)));
    await act(async () => focus({ updatedAt: '2026-10-24T00:00:05.000Z' }));
    expect(rendered).toHaveBeenCalledTimes(1);
    await act(async () => focus({ name: 'Renamed' }));
    expect(rendered).toHaveBeenLastCalledWith('Renamed');
    expect(rendered).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
  }
});

it('shows who an assistant is beside the session title, and nothing extra for an ordinary session', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  focus({
    name: 'Pipeline review',
    profile: { name: 'mira-sales', displayName: 'Mira' },
    identity: { position: { id: 'sales', title: 'Director of Sales' } },
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  const text = (id: string) => container.querySelector('[data-testid="' + id + '"]')?.textContent;
  try {
    await act(async () => root.render(createElement(TopBar)));
    expect(text('session-title')).toBe('Pipeline review');
    expect(text('session-identity')).toBe('Mira · Director of Sales');
    await act(async () => focus({ name: 'release', profile: { name: 'generalist' } }));
    expect(text('session-title')).toBe('release');
    expect(text('session-identity')).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
  }
});

it('keeps the owner’s title and rename target while a workflow step owns the controls', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  focus({ name: 'Blog Post (marketing)' });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const title = () => container.querySelector('[data-testid="session-title"]') as HTMLButtonElement;
  try {
    await act(async () => root.render(createElement(TopBar)));
    expect(title().textContent).toBe('Blog Post (marketing)');
    await act(async () =>
      sessionsStore.setState((state) => ({
        ...state,
        activeId: 'step',
        tabOwnerId: 'focused',
        byId: {
          ...state.byId,
          step: {
            ...state.byId.focused,
            summary: { ...state.byId.focused.summary, id: 'step', name: 'concept-review:step' },
          },
        },
      })),
    );
    expect(title().textContent).toBe('Blog Post (marketing)');
    await act(async () => applySessionInteractions({ focused: false, step: false }));
    expect(title().tagName).toBe('SPAN');
    expect(title().textContent).toBe('Blog Post (marketing)');
    expect(container.querySelector('[data-testid="session-title-input"]')).toBeNull();
    await act(async () => applySessionInteractions({ focused: true, step: true }));
    expect(title().tagName).toBe('BUTTON');
    await act(async () => title().click());
    const input = container.querySelector('[data-testid="session-title-input"]') as HTMLInputElement;
    expect(input.value).toBe('Blog Post (marketing)');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Renamed parent');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(renameSession).toHaveBeenCalledWith('Renamed parent', 'focused');
    expect(sessionsStore.state.activeId).toBe('step');
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.clearAllMocks();
  }
});
