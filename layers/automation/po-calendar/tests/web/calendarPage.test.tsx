// First, so the UI library sees the DOM when it loads; its portals stay empty otherwise.
import './calendarDom';
import { PO_CLOUD_HOST_ID } from '@agimon-ai/po-core/web';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CalendarHomeCard,
  CalendarHomeCardView,
} from '../../src/extensions/(frontend)/fill/_components/CalendarHomeCard';
import { CalendarPage } from '../../src/extensions/(frontend)/fill/_components/CalendarPage';
import calendarTile from '../../src/extensions/(frontend)/fill/Calendar.dashboard-tiles.web';
import calendarLegacy from '../../src/extensions/(frontend)/fill/Calendar.home-apps.web';
import type { CalendarEvent } from '../../src/types/calendar';
import { cleanup, fireEvent, render, waitFor } from './calendarDom';

const transport = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('../../generated/client', () => ({
  apiScopes: ['host', 'workspace', 'session'],
  get api() {
    return transport.current;
  },
}));
// Po Cloud's Calendar answers over the cloud's own browser transport.
const cloud = vi.hoisted(() => ({
  hosts: [] as string[],
  fetch: vi.fn<(input: string, init?: RequestInit) => Promise<Response>>(),
}));
vi.mock('@agimon-ai/po-web-security/browser', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-web-security/browser')>()),
  browserTransportForHost: (hostId: string) => ({
    active: () => true,
    fetch: (input: string, init?: RequestInit) => {
      cloud.hosts.push(hostId);
      return cloud.fetch(input, init);
    },
  }),
}));

function event(patch: Partial<CalendarEvent>): CalendarEvent {
  return {
    id: 'e',
    title: 'Review changes',
    prompt: 'Review the diff',
    owner: { level: 'global' },
    schedule: { kind: 'interval', seconds: 300 },
    target: { kind: 'newSession', workspaceId: 'w' },
    status: 'active',
    nextDueAt: Date.now() + 60_000,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...patch,
  } as CalendarEvent;
}
function mountPage(events: (CalendarEvent & { occurrences?: number[] })[], pageSize = 200) {
  const global = {
    targets: vi.fn(async () => ({
      ok: true,
      data: {
        owner: { level: 'global' },
        workspaces: [{ id: 'w', name: 'Work', path: '/work', active: true }],
        sessions: [],
      },
    })),
    // A small stand-in for the server: filters by title, then pages.
    list: vi.fn(async ({ query }: { query: { q?: string; cursor?: string } }) => {
      const matched = events.filter((e) => !query.q || e.title.toLowerCase().includes(query.q.toLowerCase()));
      const start = Number(query.cursor ?? 0);
      const end = start + pageSize;
      return {
        ok: true,
        data: {
          events: matched.slice(start, end),
          ...(end < matched.length ? { cursor: String(end) } : {}),
          total: events.length,
          matched: matched.length,
        },
      };
    }),
    history: vi.fn(async () => ({
      ok: true,
      data: {
        occurrences: [
          { id: 'o', eventId: 'a', revision: 1, dueAt: Date.now(), state: 'skipped', skippedCount: 0, error: 'Busy' },
        ],
      },
    })),
    ask: vi.fn(async () => ({ ok: true, data: { sessionId: 'change' } })),
    runNow: vi.fn(async () => ({ ok: true })),
    cancel: vi.fn(async () => ({ ok: true })),
  };
  transport.current = { host: global };
  const slot = slotPropsFixture();
  return { ...render(<CalendarPage {...slot.props} />), global, list: global.list, actions: slot.actions };
}
const agenda = (view: ReturnType<typeof mountPage>) => fireEvent.mouseDown(view.getByRole('tab', { name: 'Agenda' }));

beforeEach(() => {
  document.body.innerHTML = '';
});
afterEach(cleanup);

describe('Calendar Home and workspace tiles', () => {
  it('dual-publishes the same identity without moving the old Home slot', () => {
    expect(calendarTile).toMatchObject({
      slot: 'dashboard-tiles',
      id: 'calendar',
      order: 20,
      data: { version: 1, title: 'Calendar', size: 'wide', column: 'side', surfaces: ['home', 'workspace'] },
    });
    expect(calendarTile.data).not.toHaveProperty('open');
    expect(calendarLegacy).toMatchObject({ slot: 'home-apps', id: 'calendar', data: { column: 'main' } });
  });

  it('says nothing is scheduled in one quiet line and offers one Calendar action without a nested frame', () => {
    const onOpen = vi.fn();
    const view = render(<CalendarHomeCardView bodyOnly dueToday={0} rows={[]} state="populated" onOpen={onOpen} />);
    expect(view.getByText('Nothing scheduled.')).toBeTruthy();
    expect(view.getAllByRole('button', { name: 'Open Calendar' })).toHaveLength(1);
    expect(view.queryByTestId('calendar-home-card')).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Open Calendar' }));
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it('reads only the selected workspace and keeps one body action without a nested frame', async () => {
    const scopedEvent = event({
      id: 'scoped',
      title: 'Product review',
      owner: { level: 'workspace', workspaceId: 'w' },
    });
    const scoped = {
      targets: vi.fn(async () => ({
        ok: true,
        data: { owner: { level: 'workspace', workspaceId: 'w' }, workspaces: [], sessions: [] },
      })),
      list: vi.fn(async () => ({ ok: true, data: { events: [scopedEvent], total: 1, matched: 1 } })),
    };
    const global = { targets: vi.fn(), list: vi.fn() };
    const workspace = vi.fn(() => scoped);
    transport.current = { host: global, workspace };
    const { props } = slotPropsFixture();
    const openPage = vi.fn();
    const view = render(<CalendarHomeCard {...props} openPage={openPage} workspaceId="host/w" bodyOnly />);
    await waitFor(() => expect(view.getByText(/Product review/)).toBeTruthy());
    expect(workspace).toHaveBeenCalledWith('host/w');
    expect(global.targets).not.toHaveBeenCalled();
    expect(global.list).not.toHaveBeenCalled();
    expect(view.getAllByRole('button', { name: 'Open Calendar' })).toHaveLength(1);
    fireEvent.click(view.getByRole('button', { name: 'Open Calendar' }));
    expect(openPage).toHaveBeenCalledWith('calendar');
    expect(view.queryByTestId('calendar-home-card')).toBeNull();
    scoped.list.mockResolvedValue({ ok: false, error: 'Offline' } as never);
    view.rerender(<CalendarHomeCard {...props} openPage={openPage} workspaceId="host/other" bodyOnly />);
    expect(view.queryByText(/Product review/)).toBeNull();
    await waitFor(() => expect(view.getByText('Could not load events')).toBeTruthy());
    expect(workspace).toHaveBeenCalledWith('host/other');
    expect(view.queryByText(/Product review/)).toBeNull();
  });

  it('keeps the global legacy Home card and its open action', async () => {
    const global = {
      targets: vi.fn(async () => ({ ok: true, data: { owner: { level: 'global' }, workspaces: [], sessions: [] } })),
      list: vi.fn(async () => ({ ok: true, data: { events: [], total: 0, matched: 0 } })),
    };
    transport.current = { host: global };
    const { props } = slotPropsFixture();
    const openPage = vi.fn();
    const view = render(<CalendarHomeCard {...props} openPage={openPage} />);
    await waitFor(() => expect(view.getByText('Nothing scheduled')).toBeTruthy());
    fireEvent.click(view.getByRole('button', { name: 'Open Calendar' }));
    expect(openPage).toHaveBeenCalledWith('calendar');
  });
});

describe('Calendar global page', () => {
  it('opens on the month, listing each day of runs in the device timezone', async () => {
    const today = new Date();
    today.setHours(9, 0, 0, 0);
    const view = mountPage([{ ...event({ id: 'a', title: 'Alpha' }), occurrences: [today.getTime()] }]);
    // The day's chip, and today's card beside the grid.
    await waitFor(() => expect(view.getAllByText('Alpha')).toHaveLength(2));
    expect(view.list).toHaveBeenCalledWith({
      query: expect.objectContaining({ tz: Intl.DateTimeFormat().resolvedOptions().timeZone }),
    });
    expect(view.getByText('1 scheduled event')).toBeTruthy();
    fireEvent.click(view.getAllByText('Alpha')[0]!);
    await waitFor(() => expect(view.getByText('Review the diff')).toBeTruthy());
  });
  it('creates on a chosen future day with its date filled in, and offers nothing on past days', async () => {
    const view = mountPage([]);
    await waitFor(() => expect(view.getAllByRole('button', { name: /^New event on / }).length).toBeGreaterThan(0));
    const label = (at: Date) => at.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    // Either neighbour may sit outside this month's grid; check whichever is shown.
    if (view.queryByRole('region', { name: label(yesterday) }))
      expect(view.queryByRole('button', { name: `New event on ${label(yesterday)}` })).toBeNull();
    const future = view.queryByRole('button', { name: `New event on ${label(tomorrow)}` });
    if (!future) return;
    fireEvent.click(future);
    const iso = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, '0')}-${String(tomorrow.getDate()).padStart(2, '0')}`;
    expect(((await view.findByLabelText('Date')) as HTMLInputElement).value).toBe(iso);
    expect((view.getByLabelText('Time') as HTMLInputElement).value).toBe('09:00');
  });
  it('lists every event on this host in the agenda', async () => {
    const view = mountPage([event({ id: 'a', title: 'Alpha' }), event({ id: 'b', title: 'Beta' })]);
    agenda(view);
    await waitFor(() => expect(view.getByText('Alpha')).toBeTruthy());
    expect(view.getByText('Beta')).toBeTruthy();
    expect(view.getByText('2 of 2 events')).toBeTruthy();
  });
  it('opens an event with its recent runs and asks Po to change it in a new session', async () => {
    const view = mountPage([event({ id: 'a', title: 'Alpha' })]);
    agenda(view);
    await waitFor(() => expect(view.getByText('Alpha')).toBeTruthy());
    fireEvent.click(view.getByText('Alpha'));
    await waitFor(() => expect(view.getByText('Busy', { exact: false })).toBeTruthy());
    // Loaded runs re-render the page; an unstable events reference would refetch them forever.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(view.global.history).toHaveBeenCalledTimes(1);
    expect(view.global.history).toHaveBeenCalledWith({ params: { id: 'a' } });
    expect(view.getByText('a', { selector: 'code' })).toBeTruthy();
    fireEvent.change(view.getByLabelText('Ask Po to change this event'), { target: { value: ' Move it to 10:00 ' } });
    fireEvent.click(view.getByRole('button', { name: 'Ask Po' }));
    await waitFor(() => expect(view.actions).toContainEqual({ action: 'openSession', target: 'change' }));
    expect(view.global.ask).toHaveBeenCalledWith({ params: { id: 'a' }, body: { request: 'Move it to 10:00' } });
    view.global.ask.mockResolvedValueOnce({ ok: false, error: 'Nope' } as never);
    fireEvent.change(view.getByLabelText('Ask Po to change this event'), { target: { value: 'Again' } });
    fireEvent.click(view.getByRole('button', { name: 'Ask Po' }));
    await waitFor(() => expect(view.getByRole('alert').textContent).toBe('Po could not start the change. Try again.'));
  });
  it("pages the open event's runs and opens a run session", async () => {
    const view = mountPage([event({ id: 'a', title: 'Alpha' })]);
    view.global.history
      .mockResolvedValueOnce({
        ok: true,
        data: {
          occurrences: [
            {
              id: 'o1',
              eventId: 'a',
              revision: 1,
              dueAt: Date.now(),
              state: 'succeeded',
              skippedCount: 0,
              sessionId: 'run',
            },
          ],
          cursor: 'next',
        },
      } as never)
      .mockResolvedValueOnce({
        ok: true,
        data: {
          occurrences: [{ id: 'o2', eventId: 'a', revision: 1, dueAt: Date.now(), state: 'failed', skippedCount: 0 }],
        },
      } as never);
    agenda(view);
    fireEvent.click(await view.findByText('Alpha'));
    fireEvent.click(await view.findByRole('button', { name: 'More history' }));
    await waitFor(() => expect(view.queryByRole('button', { name: 'More history' })).toBeNull());
    expect(view.global.history).toHaveBeenLastCalledWith({ params: { id: 'a' }, query: { cursor: 'next' } });
    expect(view.getByRole('dialog').textContent).toContain('Failed');
    fireEvent.click(view.getByRole('button', { name: 'Open run session' }));
    expect(view.actions).toContainEqual({ action: 'openSession', target: 'run' });
  });
  it('keeps the details open through the reload after an action and returns focus to the card', async () => {
    const view = mountPage([event({ id: 'a', title: 'Alpha' })]);
    agenda(view);
    const card = (await view.findByText('Alpha')).closest('button')!;
    card.focus();
    fireEvent.click(card);
    const details = await view.findByRole('dialog');
    fireEvent.click(view.getByRole('button', { name: 'Run now' }));
    await waitFor(() => expect(view.global.runNow).toHaveBeenCalledWith({ params: { id: 'a' } }));
    await waitFor(() => expect(view.global.history).toHaveBeenCalledTimes(2));
    // The same details stayed open: a remount would have lost the card they opened from.
    expect(view.getByRole('dialog')).toBe(details);
    fireEvent.keyDown(details, { key: 'Escape' });
    await waitFor(() => expect(view.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement?.textContent).toContain('Alpha'));
  });
  it('stays on the chosen month day through the reload after an action', async () => {
    const day = new Date();
    day.setDate(day.getDate() === 1 ? 2 : 1);
    day.setHours(9, 0, 0, 0);
    const view = mountPage([{ ...event({ id: 'a', title: 'Alpha' }), occurrences: [day.getTime()] }]);
    const label = day.toLocaleDateString('en', { weekday: 'long', day: 'numeric', month: 'long' });
    fireEvent.click((await view.findAllByRole('button', { name: label }))[0]!);
    const card = await waitFor(() => document.querySelector<HTMLElement>('aside [data-event-id="a"]')!);
    card.focus();
    fireEvent.click(card);
    fireEvent.click(await view.findByRole('button', { name: 'Run now' }));
    await waitFor(() => expect(view.global.history).toHaveBeenCalledTimes(2));
    fireEvent.keyDown(view.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(view.queryByRole('dialog')).toBeNull());
    expect(view.getByRole('heading', { name: label })).toBeTruthy();
    await waitFor(() => expect(document.activeElement?.getAttribute('data-event-id')).toBe('a'));
  });
  it('closes the details when an action leaves the event outside the filters, instead of showing it stale', async () => {
    const events = [event({ id: 'a', title: 'Alpha' })];
    const view = mountPage(events);
    agenda(view);
    fireEvent.click(await view.findByText('Alpha'));
    await view.findByRole('dialog');
    // The server's default filter hides cancelled events, so the reload no longer lists it.
    events.length = 0;
    fireEvent.keyDown(view.getByRole('button', { name: 'More actions' }), { key: 'Enter' });
    fireEvent.click(await view.findByRole('menuitem', { name: 'Cancel event' }));
    fireEvent.click(await view.findByRole('button', { name: 'Cancel event' }));
    await waitFor(() => expect(view.global.cancel).toHaveBeenCalledWith({ params: { id: 'a' } }));
    await waitFor(() => expect(view.queryByRole('dialog')).toBeNull());
    expect(view.queryByRole('button', { name: 'Run now' })).toBeNull();
  });
  it('searches by title and clears the filters', async () => {
    const view = mountPage([event({ id: 'a', title: 'Alpha' }), event({ id: 'b', title: 'Beta' })]);
    agenda(view);
    await waitFor(() => expect(view.getByText('Alpha')).toBeTruthy());
    fireEvent.change(view.getByPlaceholderText('Search events'), { target: { value: 'zzzz' } });
    await waitFor(() => expect(view.getByText('No events match')).toBeTruthy());
    expect(view.list).toHaveBeenLastCalledWith({ query: expect.objectContaining({ q: 'zzzz', status: 'open' }) });
    // The toolbar and the empty state both offer it; the empty state is the one in view.
    fireEvent.click(view.getAllByRole('button', { name: 'Clear filters' }).at(-1)!);
    await waitFor(() => expect(view.getByText('Alpha')).toBeTruthy());
  });
  it('loads the next page on request', async () => {
    const view = mountPage([event({ id: 'a', title: 'Alpha' }), event({ id: 'b', title: 'Beta' })], 1);
    agenda(view);
    await waitFor(() => expect(view.getByText('1 of 2 events')).toBeTruthy());
    expect(view.queryByText('Beta')).toBeNull();
    fireEvent.click(view.getByText('Load more'));
    await waitFor(() => expect(view.getByText('Beta')).toBeTruthy());
    expect(view.getByText('2 of 2 events')).toBeTruthy();
    expect(view.queryByText('Load more')).toBeNull();
  });
  it('shows the empty state when nothing is scheduled', async () => {
    const view = mountPage([]);
    agenda(view);
    await waitFor(() => expect(view.getByText('Nothing scheduled')).toBeTruthy());
    expect(cloud.fetch).not.toHaveBeenCalled();
  });
  it("joins Po Cloud's events while signed in, names where each lives, and acts on each one's own host", async () => {
    const standup = event({ id: 'c1', title: 'Standup', homeHostId: 'cloud-home', nextDueAt: Date.now() + 30_000 });
    cloud.hosts.length = 0;
    cloud.fetch.mockImplementation(async (input, init) => {
      const path = input.split('?')[0]!;
      if (path.endsWith('/targets'))
        return Response.json({
          owner: { level: 'global' },
          workspaces: [{ id: 'personal', name: 'Personal', path: '/personal', active: true }],
          sessions: [],
        });
      if (path.endsWith('/ask')) return Response.json({ sessionId: 'cloud-change' });
      if (path.endsWith('/run-now')) return Response.json(standup);
      if (path.endsWith('/history')) return Response.json({ occurrences: [] });
      if (init?.method === undefined || init.method === 'GET')
        return Response.json({ events: [standup], total: 1, matched: 1 });
      return Response.json({ error: 'Unexpected' }, { status: 500 });
    });
    const local = event({ id: 'a', title: 'Alpha' });
    const global = {
      targets: vi.fn(async () => ({ ok: true, data: { owner: { level: 'global' }, workspaces: [], sessions: [] } })),
      list: vi.fn(async () => ({ ok: true, data: { events: [local], total: 1, matched: 1 } })),
      history: vi.fn(async () => ({ ok: true, data: { occurrences: [] } })),
      ask: vi.fn(),
    };
    transport.current = { host: global };
    const slot = slotPropsFixture();
    const view = render(<CalendarPage {...slot.props} poCloud={{ label: 'Po Cloud' }} />);
    agenda(view as never);
    await waitFor(() => expect(view.getByText('Standup')).toBeTruthy());
    expect(view.getByText('Alpha')).toBeTruthy();
    expect(view.getByText('Po Cloud · All workspaces')).toBeTruthy();
    expect(view.getByText('This computer · All workspaces')).toBeTruthy();
    expect(view.getByText('2 of 2 events')).toBeTruthy();
    expect(new Set(cloud.hosts)).toEqual(new Set([PO_CLOUD_HOST_ID]));

    fireEvent.click(view.getByText('Standup'));
    fireEvent.change(await view.findByLabelText('Ask Po to change this event'), { target: { value: 'Later' } });
    fireEvent.click(view.getByRole('button', { name: 'Ask Po' }));
    await waitFor(() =>
      expect(slot.actions).toContainEqual({ action: 'openSession', target: `${PO_CLOUD_HOST_ID}/cloud-change` }),
    );
    expect(global.ask).not.toHaveBeenCalled();
    // The event's own actions go to the host it lives on.
    fireEvent.click(view.getByRole('button', { name: 'Run now' }));
    await waitFor(() =>
      expect(cloud.fetch).toHaveBeenCalledWith(
        '/api/plugins/calendar/events/c1/run-now',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    expect(view.queryByText('Cannot read', { exact: false })).toBeNull();
  });
});
