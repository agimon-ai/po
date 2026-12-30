// @vitest-environment jsdom
import type { WebTemplateRail } from '@agimon-ai/po-core/web';
import { setDockOpen, setDockTab } from '@agimon-ai/po-web-dashboard';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { SessionsRoster } from '../../src/extensions/(frontend)/template/_scene/SessionsRoster';
import { StudioHud } from '../../src/extensions/(frontend)/template/_scene/StudioHud';
import { WorldMap } from '../../src/extensions/(frontend)/template/_scene/WorldMap';

const summaries = vi.hoisted(() => [
  { id: 'one', name: 'Building', workspaceId: 'camp', running: true, pendingApprovalCount: 2 },
  { id: 'two', name: 'Waiting', workspaceId: 'camp', awaitingInput: true },
  { id: 'three', name: 'Remote', workspaceId: 'other', pendingApprovalCount: 8 },
  { id: 'four', name: 'Welcome', workspaceId: null, coordinator: true },
]);
const navigate = vi.hoisted(() => vi.fn());
const blocker = vi.hoisted(() => vi.fn());
vi.mock('@tanstack/react-router', () => ({ useBlocker: blocker, useNavigate: () => navigate }));
vi.mock('@agimon-ai/po-web-dashboard', async () => {
  const { Store } = await import('@tanstack/react-store');
  return {
    sessionDisplayName: (summary: { name: string }) => summary.name,
    dashboardRouteFrom: ({ location }: { location: unknown }) => location,
    HOST_SLOTS: { rail: 'rail' },
    railSummaries: new Store(new Map()),
    groupRailSessions: (data: unknown[]) => ({ data, headings: new Map() }),
    sessionsStore: new Store({
      transferringToId: 'handoff',
      order: summaries.map((row) => row.id),
      byId: Object.fromEntries(summaries.map((summary) => [summary.id, { summary }])),
    }),
    workspacesStore: new Store({ byId: {} }),
    crewPortrait: () => ({ src: 'portrait' }),
    defaultHostId: () => 'Office',
    splitHostId: () => null,
    setDockOpen: vi.fn(),
    setDockTab: vi.fn(),
    watchDashboardTranscriptReadOnly: vi.fn(),
  };
});
vi.mock('@agimon-ai/po-web-dashboard/views', () => ({
  RailSessionWork: () => null,
  useRailWorkOpen: () => ({ isOpen: () => false, toggle: () => undefined }),
  StagedUpdate: () => null,
  PluginSurface: ({
    slot,
    sessionId,
    outbackVoiceMode,
  }: {
    outbackVoiceMode?: string;
    slot: string;
    sessionId: string | null;
  }) =>
    slot === 'outback.voice' ? (
      <button data-testid="voice">
        {sessionId}:{outbackVoiceMode}
      </button>
    ) : slot === 'rail' && sessionId === null ? (
      <>
        <button>Calendar</button>
        <button>Space</button>
      </>
    ) : (
      <p>Approval for {sessionId}</p>
    ),
  SessionTranscriptView: () => null,
}));
vi.mock('../../src/extensions/(frontend)/template/_scene/SessionActions', () => ({ SessionActions: () => null }));
vi.mock('../../src/extensions/(frontend)/template/_activity/useStudioAttention', () => ({
  useStudioAttention: (sessions: typeof summaries) =>
    new Map(
      sessions.map((row) => [
        row.id,
        {
          groups: new Map(row.pendingApprovalCount ? [['approval', row.pendingApprovalCount]] : []),
          residualWaitingCount: Number(!!row.awaitingInput),
          waiting: row.pendingApprovalCount ?? 0,
          failed: false,
          offline: false,
        },
      ]),
    ),
}));
const rail = {
  workspaces: ['camp', 'other', null].map((id) => ({
    id: id ?? 'legacy',
    legacy: !id,
    name: id,
    available: true,
    sessions: summaries.filter((row) => row.workspaceId === id),
  })),
} as unknown as WebTemplateRail;
let root: ReturnType<typeof createRoot>;
it('opens global apps from the dock without a selected session', () => {
  mount(null);
  expect(click('Plugins').querySelector('svg')).not.toBeNull();
  expect(navigate).toHaveBeenCalledExactlyOnceWith({ to: '/plugins' });
  expect(click('Home').closest('nav')).not.toBeNull();
  const apps = document.querySelector('button[aria-label="Apps"]')!;
  expect(apps.getAttribute('aria-expanded')).toBe('false');
  expect(document.body.textContent).not.toContain('Calendar');
  for (const label of ['Calendar', 'Space']) {
    click('Apps');
    expect(apps.getAttribute('aria-expanded')).toBe('true');
    const panel = document.getElementById(apps.getAttribute('aria-controls')!);
    expect(panel?.textContent).toContain(label);
    expect(panel?.querySelector('[aria-label="Home"], [aria-label="Plugins"]')).toBeNull();
    click(label);
    expect(apps.getAttribute('aria-expanded')).toBe('false');
  }
});
function mount(selectedId: string | null, onVoiceTarget = vi.fn(), onCreate = vi.fn()) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const div = document.createElement('div');
  document.body.append(div);
  root = createRoot(div);
  const select = vi.fn();
  act(() =>
    root.render(
      <StudioHud
        rail={rail}
        onVoiceTarget={onVoiceTarget}
        onCreate={onCreate}
        workspaceId="camp"
        workspaceName="Camp"
        selectedId={selectedId}
        onSelect={select}
        stations={[]}
        onHome={vi.fn()}
        onMore={vi.fn()}
      />,
    ),
  );
  return select;
}
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
function click(label: string) {
  const button = Array.from(document.querySelectorAll('button')).find(
    (el) => (el.getAttribute('aria-label') ?? el.textContent) === label,
  )!;
  act(() => {
    button.focus();
    button.click();
  });
  return button;
}
function search(value: string) {
  const input = document.querySelector('input')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
it('opens Sessions during chat, filters all workspace and General rows, travels once', () => {
  const select = mount('one');
  click('Sessions');
  const roster = document.querySelector('[data-studio-roster]')!;
  expect(Array.from(roster.querySelectorAll('h3'), (node) => node.textContent)).toEqual(['camp', 'other', 'General']);
  expect(roster.textContent).toContain('Coordinator');
  expect(roster.textContent).not.toContain('Office');
  expect(roster.querySelector('[aria-label="Queue for Building"]')?.textContent).toContain('2 approvals');
  click('Running');
  const list = document.querySelector('[data-studio-roster]')!;
  expect(list.textContent).toContain('Building');
  expect(list.textContent).not.toContain('Welcome');
  click('Recent');
  expect(list.textContent).toContain('Remote');
  expect(list.textContent).not.toContain('Building');
  const scope = document.querySelector('select')!;
  act(() => {
    scope.value = 'general';
    scope.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(list.textContent).not.toContain('Remote');
  search('nothing');
  expect(list.textContent).toContain('No matching sessions.');
  search('four');
  act(() =>
    Array.from(list.querySelectorAll('button'))
      .find((b) => b.textContent?.includes('Welcome'))!
      .click(),
  );
  expect(select).toHaveBeenCalledExactlyOnceWith('four');
});
it('names an assistant by its own name and position, however long, and an ordinary session by its title', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const identity = {
    name: 'Mira Alexandria Montgomery-Featherstonehaugh of the Northern Region',
    role: 'Director of International Enterprise Sales and Customer Success',
    initials: 'MA',
  };
  const div = document.createElement('div');
  document.body.append(div);
  root = createRoot(div);
  act(() =>
    root.render(
      <SessionsRoster
        rail={
          {
            workspaces: [
              {
                id: 'camp',
                name: 'camp',
                available: true,
                sessions: [
                  { id: 'mira', name: 'Pipeline review', assistant: true, identity },
                  { id: 'plain', name: 'release' },
                ],
              },
            ],
          } as unknown as WebTemplateRail
        }
        workspaceId="camp"
        dismiss={vi.fn()}
        stations={[]}
        selectedId={null}
        onSelect={vi.fn()}
      />,
    ),
  );
  const text = div.textContent!;
  expect(text).toContain(identity.name);
  expect(text).toContain(identity.role);
  expect(text).not.toContain('Pipeline review');
  expect(text).toContain('release');
});
it('scopes monitor counts, restores pins, focus and filter after queue close', async () => {
  const select = mount(null);
  click('Sessions');
  click('Activity');
  const monitor = document.querySelector('[data-studio-monitor]')!;
  expect(monitor.textContent).not.toContain('Remote');
  expect(monitor.querySelector('output')?.textContent).toContain('2 approvals1 question');
  click('Pin Building');
  search('Building');
  monitor.scrollTop = 42;
  const trigger = click('Queue for Building');
  monitor.scrollTop = 0;
  expect(document.body.textContent).toContain('Approval for one');
  click('Close (decide later)');
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  expect(document.activeElement).toBe(trigger);
  expect(monitor.scrollTop).toBe(42);
  expect(monitor.querySelector('input')?.value).toBe('Building');
  expect(monitor.textContent).toContain('1 of 2 pinned');
  expect(select).not.toHaveBeenCalled();
});
it('routes chat Activity only to the selected session', () => {
  mount('two');
  click('Sessions');
  click('Activity');
  expect(setDockTab).toHaveBeenCalledWith('two', 'activity');
  expect(setDockOpen).toHaveBeenCalledWith(true);
  expect(document.querySelector('[data-studio-monitor]')).toBeNull();
});

it('opens only the requested session from the roster queue', () => {
  const select = mount(null);
  click('Sessions');
  click('Queue for Building');
  expect(document.body.textContent).toContain('Approval for one');
  click('Open session');
  expect(select).toHaveBeenCalledExactlyOnceWith('one');
  expect(document.querySelector('[data-studio-roster]')).toBeNull();
});
it('opens the owning session for a question without invoking approval controls', () => {
  const select = mount(null);
  click('Sessions');
  click('Activity');
  click('Answer question');
  expect(select).toHaveBeenCalledExactlyOnceWith('two');
  expect(document.body.textContent).not.toContain('Session queue');
});

it('offers hands-free modes before choosing a session and only forwards the chosen destination', () => {
  const target = vi.fn();
  const select = mount(null, target);
  click('Hands-free voice');
  expect(document.querySelector('[data-studio-roster]')).toBeNull();
  expect(document.querySelector('[data-testid=voice]')).toBeNull();
  expect(document.querySelector('[data-slot=popover-content]')?.textContent).toContain('Live');
  click('Daily Work');
  expect(target).not.toHaveBeenCalled();
  act(() =>
    Array.from(document.querySelectorAll<HTMLButtonElement>('[data-studio-roster] button'))
      .find((b) => b.textContent?.includes('Building'))!
      .click(),
  );
  expect(select).toHaveBeenCalledExactlyOnceWith('one');
  expect(target).toHaveBeenCalledExactlyOnceWith('daily', 'one');
});
it('clears dismissed choices and routes Live creation through the normal new session dialog', () => {
  const target = vi.fn();
  const create = vi.fn();
  mount(null, target, create);
  click('Hands-free voice');
  click('Daily Work');
  click('Back');
  const newSession = () =>
    act(() => document.querySelector<HTMLButtonElement>('[data-studio-roster] > button:last-child')!.click());
  click('Sessions');
  newSession();
  expect(create).toHaveBeenCalledOnce();
  expect(target).not.toHaveBeenCalled();
  click('Hands-free voice');
  click('Live');
  newSession();
  expect(create).toHaveBeenCalledTimes(2);
  expect(target).toHaveBeenCalledExactlyOnceWith('live');
});
it('remounts the voice surface for each destination without carrying the previous mode', () => {
  mount('one');
  const render = (selectedId: string, voiceMode?: 'daily' | 'live') =>
    act(() =>
      root.render(
        <StudioHud
          rail={rail}
          workspaceId="camp"
          workspaceName="Camp"
          selectedId={selectedId}
          voiceMode={voiceMode}
          onSelect={vi.fn()}
          stations={[]}
          onHome={vi.fn()}
          onMore={vi.fn()}
        />,
      ),
    );
  render('one', 'daily');
  const first = document.querySelector('[data-testid=voice]');
  expect(first?.textContent).toBe('one:daily');
  render('two');
  expect(first?.isConnected).toBe(false);
  expect(document.querySelector('[data-testid=voice]')?.textContent).toBe('two:');
});

it('blocks changing destinations only while the owner may still be listening', () => {
  mount('one');
  const trigger = document.querySelector<HTMLElement>('[data-testid=voice]')!;
  trigger.dataset.outbackVoiceActive = 'true';
  const guard = blocker.mock.calls.find(([options]) => !options.disabled)![0];
  const switchTo = (sessionId: string) => guard.shouldBlockFn({ next: { kind: 'session', sessionId } });
  expect(switchTo('one')).toBe(false);
  expect(switchTo('handoff')).toBe(false);
  act(() => {
    expect(switchTo('two')).toBe(true);
  });
  expect(document.body.textContent).toContain('End voice in this conversation');
  click('Back to conversation');
  expect(trigger.isConnected).toBe(true);
  trigger.dataset.outbackVoiceMuted = 'true';
  expect(switchTo('two')).toBe(false);
  expect(switchTo('three')).toBe(false);
  expect(trigger.dataset.outbackVoiceActive).toBe('true');
  delete trigger.dataset.outbackVoiceMuted;
  delete trigger.dataset.outbackVoiceActive;
  expect(switchTo('two')).toBe(false);
});

it('offers Add workspace even with no populated camps', async () => {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  const add = vi.fn();
  const visit = vi.fn();
  await act(async () => root.render(<WorldMap camps={[]} open setOpen={vi.fn()} visit={visit} onAddWorkspace={add} />));
  const item = document.querySelector<HTMLElement>('[role="menuitem"]');
  expect(item?.textContent).toContain('Add workspace');
  await act(async () => item!.click());
  expect(add).toHaveBeenCalledTimes(1);
  expect(visit).not.toHaveBeenCalled();
});
