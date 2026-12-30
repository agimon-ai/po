import { formatMessage } from '@agimon-ai/po-core/locale';

import './calendarDom';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useCalendarRevision } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/calendarRevision';
import {
  calendarInput as localizedCalendarInput,
  useCalendar as localizedUseCalendar,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/useCalendar';
import { CalendarPanel } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/CalendarPanel';
import { CalendarToolCard } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/CalendarToolCard';
import type { CalendarEvent, CalendarOwner } from '../../src/types/calendar';
import type { CalendarTargetsView } from '../../src/types/calendarApi';
import { act, cleanup, fireEvent, render, renderHook, waitFor } from './calendarDom';

vi.mock('@agimon-ai/po-core/web', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-core/web')>()),
  ...(await import('../../../../../packages/core/po-core/src/web/services/hubRevisions')),
  ...(await import('../../../../../packages/core/po-core/src/web/services/i18n')),
}));
import { setHubRevisions } from '../../../../../packages/core/po-core/src/web/services/hubRevisions';
import {
  registerLocaleCatalog,
  resetLocaleForTests,
  setLocale,
} from '../../../../../packages/core/po-core/src/web/services/i18n';

const english = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(fallback, vars);
const calendarInput = (
  fields: Parameters<typeof localizedCalendarInput>[0],
  targets: Parameters<typeof localizedCalendarInput>[1],
  existing?: Parameters<typeof localizedCalendarInput>[3],
) => localizedCalendarInput(fields, targets, english, existing);
const useCalendar = (
  api: Parameters<typeof localizedUseCalendar>[0],
  sessionId: string,
  ...args: Parameters<typeof localizedUseCalendar> extends [unknown, unknown, unknown, ...infer Tail] ? Tail : never
) => localizedUseCalendar(api, sessionId, { locale: 'en', t: english }, ...args);

const transport = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('../../generated/client', () => ({
  get api() {
    return transport.current;
  },
}));

const owner: CalendarOwner = { level: 'session', workspaceId: 'w', sessionId: 's' };
function event(patch: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'e',
    title: 'Review changes',
    prompt: 'Review the diff',
    owner,
    schedule: { kind: 'interval', seconds: 300 },
    target: { kind: 'existingSession', sessionId: 's' },
    status: 'active',
    revision: 1,
    homeHostId: 'host-a',
    nextDueAt: Date.now() + 1000,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    ...patch,
  };
}
const targets: CalendarTargetsView = {
  owner,
  workspaces: [
    { id: 'w', name: 'Work', path: '/work', active: true },
    { id: 'other', name: 'Other', path: '/other', active: true },
    { id: 'inactive', name: 'Inactive', path: '/inactive', active: false },
  ],
  sessions: [
    { sessionId: 's', workspaceId: 'w', name: 'Sleeping session', asleep: true },
    { sessionId: 'sibling', workspaceId: 'w', name: 'Sibling', asleep: false },
    { sessionId: 'outside', workspaceId: 'other', name: 'Outside', asleep: false },
  ],
};
function client(level: CalendarOwner = owner) {
  return {
    targets: vi.fn(async () => ({ ok: true, data: { ...targets, owner: level } })),
    list: vi.fn(async (_input?: unknown) => ({
      ok: true,
      data: { events: [event()], cursor: undefined as string | undefined },
    })),
    create: vi.fn(async (_input: unknown) => ({ ok: true })),
    update: vi.fn(async (_input: unknown) => ({ ok: true })),
    pause: vi.fn(async (_input: unknown) => ({ ok: true })),
    resume: vi.fn(async (_input: unknown) => ({ ok: true })),
    cancel: vi.fn(async (_input: unknown) => ({ ok: true })),
    runNow: vi.fn(async (_input: unknown) => ({ ok: true })),
    ask: vi.fn(async (_input: unknown) => ({ ok: true, data: { sessionId: 'change' } })),
    history: vi.fn(async (_input: unknown) => ({
      ok: true,
      data: { occurrences: [{ id: 'run-1', state: 'succeeded' }], cursor: 'next' as string | undefined },
    })),
  };
}
function setup() {
  const session = client();
  const workspace = client({ level: 'workspace', workspaceId: 'w' });
  const global = client({ level: 'global' });
  const api = { session: vi.fn(() => session), workspace: vi.fn(() => workspace), host: global };
  return { api, session, workspace, global };
}
type Model = ReturnType<typeof useCalendar>;
function mount(api: ReturnType<typeof setup>['api']) {
  return renderHook(() =>
    useCalendar(
      api as unknown as Parameters<typeof useCalendar>[0],
      'host/s',
      'panel',
      undefined,
      undefined,
      useCalendarRevision(),
    ),
  );
}
async function ready(result: { current: Model }) {
  await waitFor(() => expect(result.current.state).toBe('populated'));
}
/** Picks the editor's run target through the shared Select, as a keyboard user would. */
async function chooseTarget(ui: ReturnType<typeof render>, name: string) {
  fireEvent.keyDown(ui.getByRole('combobox', { name: 'Event target' }), { key: 'Enter' });
  fireEvent.click(await ui.findByRole('option', { name }));
}
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
beforeEach(() => {
  document.body.innerHTML = '';
});

describe('Calendar API workflows', () => {
  it('fetches on a pushed calendar revision, never on the old polling interval', async () => {
    const { api, session } = setup();
    setHubRevisions('calendar-test', {});
    const { result, unmount } = mount(api);
    await ready(result);
    expect(session.list).toHaveBeenCalledTimes(1);
    vi.useFakeTimers();
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180_000);
      });
      expect(session.list).toHaveBeenCalledTimes(1);
      await act(async () => {
        setHubRevisions('calendar-test', { 'host:other': 1 });
      });
      expect(session.list).toHaveBeenCalledTimes(1);
      await act(async () => {
        setHubRevisions('calendar-test', { 'host:calendar': 1 });
      });
      expect(session.list).toHaveBeenCalledTimes(2);
      unmount();
      await act(async () => {
        setHubRevisions('calendar-test', { 'host:calendar': 2 });
      });
      expect(session.list).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      setHubRevisions('calendar-test', {});
    }
  });
  it('loads all pages, changes scope, and navigates day/week/today with qualified addresses', async () => {
    const { api, session, workspace, global } = setup();
    session.list
      .mockResolvedValueOnce({ ok: true, data: { events: [event()], cursor: 'page2' } })
      .mockResolvedValueOnce({
        ok: true,
        data: { events: [event({ id: 'second', owner: { level: 'global' } })], cursor: undefined },
      });
    const { result } = mount(api);
    await ready(result);
    expect(result.current.data.events.map((e) => e.id)).toEqual(['e', 'second']);
    expect(session.list).toHaveBeenNthCalledWith(2, { query: expect.objectContaining({ cursor: 'page2' }) });
    expect(api.session).toHaveBeenCalledWith('host/s');
    act(() => result.current.actions.scope('Workspace'));
    await ready(result);
    expect(api.workspace).toHaveBeenCalledWith('host/w');
    expect(workspace.list).toHaveBeenCalled();
    act(() => result.current.actions.scope('Everything'));
    await ready(result);
    expect(global.list).toHaveBeenCalled();
    act(() => result.current.actions.scope('Everything'));
    expect(global.list).toHaveBeenCalledTimes(1);
    const range = global.list.mock.calls.at(-1)?.[0];
    act(() => result.current.actions.week(1));
    await ready(result);
    expect(global.list.mock.calls.at(-1)?.[0]).not.toEqual(range);
    const shown = result.current.data.events.length;
    act(() => result.current.actions.day((result.current.data.selectedDay! + 1) % 7));
    // Changing day keeps the current list on screen, marked busy, instead of blanking it.
    expect(result.current.state).toBe('populated');
    expect(result.current.data.events).toHaveLength(shown);
    expect(result.current.actions.busy).toBe(true);
    await ready(result);
    act(() => result.current.actions.today());
    await ready(result);
    expect(global.list.mock.calls.at(-1)?.[0]).toEqual(range);
  });

  it('creates with filtered targets, validates before saving, and retains editor after server rejection', async () => {
    const { api, session } = setup();
    const { result } = mount(api);
    await ready(result);
    act(() => result.current.actions.create());
    expect(result.current.editor?.owner).toBe('Session');
    expect(result.current.editor?.choices).toEqual([{ id: 'w', name: 'Work' }]);
    act(() => result.current.editor?.save());
    await waitFor(() => expect(result.current.editor?.error).toContain('title and prompt'));
    expect(session.create).not.toHaveBeenCalled();
    act(() => {
      result.current.editor?.set('title', '  New task  ');
      result.current.editor?.set('prompt', '  Do work  ');
      result.current.editor?.set('kind', 'Interval');
      result.current.editor?.set('targetKind', 'Existing session');
    });
    expect(result.current.editor?.fields.targetId).toBe('');
    expect(result.current.editor?.choices).toEqual([{ id: 's', name: 'Sleeping session (asleep)' }]);
    act(() => result.current.editor?.set('targetId', 's'));
    // Validation rejections (422) are written for people, so their text reaches the editor.
    session.create.mockResolvedValueOnce({ ok: false, status: 422, error: 'Save denied' } as never);
    act(() => result.current.editor?.save());
    await waitFor(() => expect(result.current.editor?.error).toBe('Save denied'));
    expect(result.current.editor?.fields.title).toBe('  New task  ');
    act(() => result.current.editor?.save());
    await waitFor(() => expect(result.current.editor).toBeUndefined());
    await ready(result);
    expect(session.create).toHaveBeenLastCalledWith({
      body: {
        title: 'New task',
        prompt: 'Do work',
        schedule: { kind: 'interval', seconds: 300 },
        target: { kind: 'existingSession', sessionId: 's' },
      },
    });
    expect(session.list).toHaveBeenCalledTimes(2);
  });

  it.each(['pause', 'runNow', 'cancel'] as const)(
    '%s uses the event owner, not the selected calendar, then refreshes',
    async (action) => {
      const { api, session, workspace } = setup();
      session.list.mockResolvedValue({
        ok: true,
        data: { events: [event({ owner: { level: 'workspace', workspaceId: 'w' } })], cursor: undefined },
      });
      const { result } = mount(api);
      await ready(result);
      act(() => result.current.actions.event(action, 'missing'));
      expect(workspace[action]).not.toHaveBeenCalled();
      act(() => result.current.actions.event(action === 'cancel' ? 'confirmCancel' : action, 'e'));
      await waitFor(() => expect(session.list).toHaveBeenCalledTimes(2));
      expect(workspace[action]).toHaveBeenCalledWith({ params: { id: 'e' } });
      expect(session[action]).not.toHaveBeenCalled();
      await ready(result);
    },
  );

  it('resumes paused events, prevents duplicate writes, and reports action failures without discarding events', async () => {
    const { api, session } = setup();
    session.list.mockResolvedValue({ ok: true, data: { events: [event({ status: 'paused' })], cursor: undefined } });
    let finish!: (value: { ok: boolean }) => void;
    session.resume.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { result } = mount(api);
    await ready(result);
    act(() => {
      result.current.actions.event('pause', 'e');
      result.current.actions.event('pause', 'e');
    });
    expect(result.current.busy).toBe(true);
    expect(session.resume).toHaveBeenCalledTimes(1);
    await act(async () => finish({ ok: true }));
    await ready(result);
    // Cancel only asks; the write waits for the confirmation.
    act(() => result.current.actions.event('cancel', 'e'));
    expect(result.current.cancelling?.id).toBe('e');
    expect(session.cancel).not.toHaveBeenCalled();
    act(() => result.current.dismissCancel());
    expect(result.current.cancelling).toBeUndefined();
    session.cancel.mockRejectedValueOnce(new Error('Host unreachable'));
    act(() => result.current.actions.event('confirmCancel', 'e'));
    expect(result.current.cancelling).toBeUndefined();
    await waitFor(() => expect(result.current.error).toBe('Host unreachable'));
    expect(result.current.data.events).toHaveLength(1);
    expect(result.current.busy).toBe(false);
  });

  it('edits a global cron event from a session calendar and preserves its owner', async () => {
    const { api, session, global } = setup();
    session.list.mockResolvedValue({
      ok: true,
      data: {
        events: [
          event({
            owner: { level: 'global' },
            schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'UTC' },
            target: { kind: 'newSession', workspaceId: 'other', cwd: '/other' },
          }),
        ],
        cursor: undefined,
      },
    });
    const { result } = mount(api);
    await ready(result);
    act(() => result.current.actions.event('edit', 'e'));
    expect(result.current.editor?.owner).toBe('Global');
    expect(result.current.editor?.fields).toMatchObject({
      kind: 'Cron',
      expr: '0 9 * * *',
      tz: 'UTC',
      targetId: 'other',
    });
    expect(result.current.editor?.choices.map((c) => c.id)).toEqual(['w', 'other']);
    act(() => result.current.editor?.set('title', 'Updated'));
    act(() => result.current.editor?.save());
    await waitFor(() =>
      expect(global.update).toHaveBeenCalledWith({
        params: { id: 'e' },
        body: expect.objectContaining({
          title: 'Updated',
          target: { kind: 'newSession', workspaceId: 'other', cwd: '/other' },
        }),
      }),
    );
    await ready(result);
    expect(result.current.editor).toBeUndefined();
  });

  it('paginates history at the viewing level, not the event owner, and preserves loaded history on errors', async () => {
    // The owner level can be gone (a closed owner session); the level that listed the event can always read it.
    const { api, session, global } = setup();
    session.list.mockResolvedValue({
      ok: true,
      data: { events: [event({ owner: { level: 'global' } })], cursor: undefined },
    });
    const { result } = mount(api);
    await ready(result);
    session.history.mockResolvedValueOnce({ ok: false, error: 'History unavailable' } as never);
    act(() => result.current.actions.event('history', 'e'));
    // Server text goes to logs; the person sees the plain sentence.
    await waitFor(() => expect(result.current.error).toBe('Runs could not load. Try again.'));
    expect(result.current.history).toBeUndefined();
    act(() => result.current.actions.event('history', 'e'));
    await waitFor(() => expect(result.current.history?.items).toHaveLength(1));
    session.history.mockResolvedValueOnce({ ok: false, error: 'Page unavailable' } as never);
    act(() => result.current.moreHistory());
    await waitFor(() => expect(result.current.error).toBe('Runs could not load. Try again.'));
    expect(result.current.history?.items).toHaveLength(1);
    session.history.mockResolvedValueOnce({
      ok: true,
      data: { occurrences: [{ id: 'run-2', state: 'failed' }], cursor: undefined },
    });
    act(() => result.current.moreHistory());
    await waitFor(() => expect(result.current.history?.items).toHaveLength(2));
    expect(session.history).toHaveBeenLastCalledWith({ params: { id: 'e' }, query: { cursor: 'next' } });
    await act(async () => result.current.moreHistory());
    expect(session.history).toHaveBeenCalledTimes(4);
    expect(global.history).not.toHaveBeenCalled();
    act(() => result.current.closeHistory());
    expect(result.current.history).toBeUndefined();
  });

  it('surfaces refresh failure after a successful write and retries without repeating the write', async () => {
    const { api, session } = setup();
    const { result } = mount(api);
    await ready(result);
    session.list.mockRejectedValueOnce(new Error('Refresh offline'));
    act(() => result.current.actions.event('runNow', 'e'));
    await waitFor(() => expect(result.current.state).toBe('error'));
    expect(result.current.error).toBe('Calendar could not load.');
    expect(session.runNow).toHaveBeenCalledTimes(1);
    act(() => result.current.actions.retry());
    await ready(result);
    expect(session.runNow).toHaveBeenCalledTimes(1);
  });

  it('does not let a stale response overwrite the newly selected scope', async () => {
    const { api, session, global } = setup();
    let finish!: (value: Awaited<ReturnType<typeof session.list>>) => void;
    session.list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { result, unmount } = mount(api);
    await waitFor(() => expect(session.list).toHaveBeenCalled());
    global.list.mockResolvedValue({ ok: true, data: { events: [event({ id: 'global-event' })], cursor: undefined } });
    act(() => result.current.actions.scope('Everything'));
    await ready(result);
    await act(async () => finish({ ok: true, data: { events: [event({ id: 'stale-event' })], cursor: undefined } }));
    expect(result.current.data.events.map((e) => e.id)).toEqual(['global-event']);
    unmount();
  });

  it('offers workspace sibling sessions but excludes sessions outside the selected owner', async () => {
    const { api, workspace } = setup();
    const { result } = mount(api);
    await ready(result);
    act(() => result.current.actions.scope('Workspace'));
    await ready(result);
    act(() => result.current.actions.create());
    act(() => result.current.editor?.set('targetKind', 'Existing session'));
    expect(result.current.editor?.choices.map((c) => c.id)).toEqual(['s', 'sibling']);
    act(() => result.current.editor?.close());
    expect(result.current.editor).toBeUndefined();
    expect(workspace.create).not.toHaveBeenCalled();
  });

  it.each(['owner', 'targets', 'list', 'cursor'] as const)(
    'recovers from %s load failures using retry',
    async (failure) => {
      const { api, session } = setup();
      if (failure === 'owner') session.targets.mockResolvedValueOnce({ ok: false, error: 'Owner failed' } as never);
      if (failure === 'targets')
        session.targets
          .mockResolvedValueOnce({ ok: true, data: targets })
          .mockResolvedValueOnce({ ok: false, error: 'Targets failed' } as never);
      if (failure === 'list') session.list.mockResolvedValueOnce({ ok: false, error: 'List failed' } as never);
      if (failure === 'cursor')
        session.list
          .mockResolvedValueOnce({ ok: true, data: { events: [], cursor: 'repeat' } })
          .mockResolvedValueOnce({ ok: true, data: { events: [], cursor: 'repeat' } });
      const { result } = mount(api);
      await waitFor(() => expect(result.current.state).toBe('error'));
      expect(result.current.error).toBe(
        failure === 'cursor'
          ? 'Calendar returned an invalid page.'
          : failure === 'targets'
            ? 'Targets could not load.'
            : 'Calendar could not load.',
      );
      act(() => result.current.actions.retry());
      await ready(result);
      expect(result.current.error).toBeUndefined();
      expect(result.current.data.events).toHaveLength(1);
    },
  );
  it.each(['pause', 'runNow', 'cancel'] as const)(
    '%s from the global page does not depend on the owner session being available',
    async (action) => {
      const { api, global } = setup();
      api.session.mockImplementation(() => {
        throw new Error('Workspace is unavailable for the owner session.');
      });
      const { result } = renderHook(() => useCalendar(api as unknown as Parameters<typeof useCalendar>[0], '', 'page'));
      await ready(result);
      act(() => result.current.actions.scope('Workspace'));
      await ready(result);
      act(() => result.current.actions.event(action === 'cancel' ? 'confirmCancel' : action, 'e'));
      await waitFor(() => expect(global[action]).toHaveBeenCalledWith({ params: { id: 'e' } }));
      await ready(result);
      expect(result.current.error).toBeUndefined();
      expect(api.session).not.toHaveBeenCalled();
    },
  );

  it('edits a session-owned event through the global page without reopening its owner session', async () => {
    const { api, global } = setup();
    api.session.mockImplementation(() => {
      throw new Error('Workspace is unavailable for the owner session.');
    });
    const { result } = renderHook(() => useCalendar(api as unknown as Parameters<typeof useCalendar>[0], '', 'page'));
    await ready(result);
    act(() => result.current.actions.scope('Workspace'));
    await ready(result);
    act(() => result.current.actions.create());
    expect(result.current.editor?.owner).toBe('Global');
    act(() => result.current.editor?.close());
    act(() => result.current.actions.event('edit', 'e'));
    expect(result.current.editor?.owner).toBe('Session');
    act(() => result.current.editor?.set('title', 'Updated from global'));
    act(() => result.current.editor?.save());
    await waitFor(() =>
      expect(global.update).toHaveBeenCalledWith({
        params: { id: 'e' },
        body: expect.objectContaining({ title: 'Updated from global' }),
      }),
    );
    expect(api.session).not.toHaveBeenCalled();
  });
});

function renderWorkflow(api: ReturnType<typeof setup>['api'], openSession?: (sessionId: string) => void) {
  transport.current = api;
  return render(
    <CalendarPanel
      sessionId="host/s"
      activeModes={['calendar']}
      openTab={vi.fn()}
      openSession={openSession}
      openTransientTab={vi.fn()}
      closeTransientTab={vi.fn()}
      fileTabFor={() => undefined}
      renderThread={() => null}
      appendComposerDraft={vi.fn()}
      attachComposerContext={vi.fn()}
      attachComposerCapture={vi.fn()}
      contextActionsFor={() => []}
      sendSessionFrame={vi.fn()}
      renderSlot={() => null}
      slotData={() => []}
      statuses={{}}
    />,
  );
}

describe('Calendar panel and event sheet workflows', () => {
  it('shows the workflow name, local owner and run destination without exposing cron or session ids', async () => {
    const { api, session } = setup();
    const workflow = {
      ...event({
        title: 'Daily marketing run',
        prompt: undefined,
        workflow: { key: 'automations/marketing-workflows/content-briefs.workflow.yml' },
        target: { kind: 'newSession', workspaceId: 'w', cwd: '/work' },
        schedule: { kind: 'cron', expr: '0 11 * * *', tz: 'America/New_York' },
      }),
      cronLabel: 'Daily at 11:00 am New York time',
    };
    const cancelled = {
      ...event({ id: 'old', title: 'Old brief', status: 'cancelled' }),
      target: { kind: 'existingSession' as const, sessionId: 'host/s' },
    };
    const remote = event({
      id: 'remote',
      title: 'Remote brief',
      target: { kind: 'existingSession', hostId: 'host-b', sessionId: 's' },
    });
    session.list.mockResolvedValue({ ok: true, data: { events: [workflow, cancelled, remote], cursor: undefined } });
    const ui = renderWorkflow(api);
    const activeCard = await ui.findByRole('button', { name: /Daily marketing run/ });
    expect(activeCard.textContent).toContain('Runs Content Briefs');
    expect(activeCard.textContent).toContain('Daily at 11:00 am New York time');
    expect(activeCard.textContent).toMatch(/Owned by.*Sleeping session · Work.*Runs in.*New session/);
    expect(activeCard.textContent).not.toContain('0 11 * * *');
    const cancelledCard = ui.getByRole('button', { name: /Old brief/ });
    expect(cancelledCard.textContent).toMatch(/Cancelled.*Was every 5 minutes.*Runs in.*Sleeping session/);
    expect(cancelledCard.textContent).not.toContain('host/s');
    expect(ui.getByRole('button', { name: /Remote brief/ }).textContent).toContain('Session name unavailable');
    fireEvent.click(activeCard);
    const details = await ui.findByRole('dialog');
    expect(details.textContent).toContain('Daily marketing run');
    expect(details.textContent).toMatch(/Owned by.*Sleeping session · Work.*Runs in.*New session/);
    expect(details.textContent).toContain('Content Briefs');
    expect(details.textContent).toContain('automations/marketing-workflows/content-briefs.workflow.yml');
    expect(details.textContent).toContain('Daily at 11:00 am New York time');
    await waitFor(() => expect(session.history).toHaveBeenCalledWith({ params: { id: 'e' } }));
    for (const action of [session.runNow, session.pause, session.cancel]) expect(action).not.toHaveBeenCalled();
  });
  it('closes event details with Escape and returns focus to the event card, even after a reload', async () => {
    const { api, session } = setup();
    const ui = renderWorkflow(api);
    const card = await ui.findByRole('button', { name: /Review changes/ });
    card.focus();
    fireEvent.click(card);
    const details = await ui.findByRole('dialog');
    fireEvent.keyDown(details, { key: 'Escape' });
    await waitFor(() => expect(ui.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(card));
    // Run now reloads the list, which replaces the card the details opened from.
    fireEvent.click(card);
    fireEvent.click(await ui.findByRole('button', { name: 'Run now' }));
    await waitFor(() => expect(session.runNow).toHaveBeenCalled());
    await waitFor(() => expect(session.history).toHaveBeenCalledTimes(3));
    fireEvent.keyDown(ui.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(ui.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement?.textContent).toContain('Review changes'));
  });
  it('opens event details and dispatches real pause, resume, run-now, edit and cancel requests', async () => {
    const { api, session } = setup();
    const ui = renderWorkflow(api);
    const menu = async (item: string) => {
      fireEvent.keyDown(await ui.findByRole('button', { name: 'More actions' }), { key: 'Enter' });
      fireEvent.click(await ui.findByRole('menuitem', { name: item }));
    };
    fireEvent.click(await ui.findByRole('button', { name: /Review changes/ }));
    session.list.mockResolvedValueOnce({
      ok: true,
      data: { events: [event({ status: 'paused' })], cursor: undefined },
    });
    await menu('Pause');
    await waitFor(() => expect(session.pause).toHaveBeenCalledWith({ params: { id: 'e' } }));
    // The details stay open through the reload and read the event's runs again.
    await waitFor(() => expect(session.history).toHaveBeenCalledTimes(2));
    // A paused event offers Resume as its one primary action.
    fireEvent.click(await ui.findByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(session.resume).toHaveBeenCalledWith({ params: { id: 'e' } }));
    await waitFor(() => expect(ui.getByRole('button', { name: 'Run now' }).hasAttribute('disabled')).toBe(false));
    fireEvent.click(ui.getByRole('button', { name: 'Run now' }));
    await waitFor(() => expect(session.runNow).toHaveBeenCalledTimes(1));
    expect(ui.getByRole('status').textContent).toBe('Run requested');
    // An active event the person owns leads with Edit event.
    await waitFor(() => expect(ui.getByRole('button', { name: 'Edit event' }).hasAttribute('disabled')).toBe(false));
    fireEvent.click(ui.getByRole('button', { name: 'Edit event' }));
    expect((ui.getByLabelText('Title') as HTMLInputElement).value).toBe('Review changes');
    fireEvent.change(ui.getByLabelText('Title'), { target: { value: 'Revised title' } });
    fireEvent.submit(ui.getByRole('form'));
    await waitFor(() =>
      expect(session.update).toHaveBeenCalledWith({
        params: { id: 'e' },
        body: expect.objectContaining({ title: 'Revised title' }),
      }),
    );
    fireEvent.click(await ui.findByRole('button', { name: /Review changes/ }));
    await menu('Cancel event');
    // Cancel asks first and offers Pause; nothing is written until the person confirms.
    expect(await ui.findByRole('button', { name: 'Pause instead' })).toBeTruthy();
    expect(session.cancel).not.toHaveBeenCalled();
    fireEvent.click(await ui.findByRole('button', { name: 'Cancel event' }));
    await waitFor(() => expect(session.cancel).toHaveBeenCalled());
  });

  it('creates through the actual sheet, changes schedule and target controls, and closes without saving', async () => {
    const { api, session } = setup();
    const ui = renderWorkflow(api);
    await ui.findByText('Review changes');
    fireEvent.click(ui.getByRole('button', { name: 'New event' }));
    fireEvent.change(ui.getByLabelText('Title'), { target: { value: 'Scheduled via sheet' } });
    fireEvent.change(ui.getByLabelText('What should Po do?'), { target: { value: 'Do this later' } });
    fireEvent.mouseDown(ui.getByRole('tab', { name: 'Interval' }), { button: 0, ctrlKey: false });
    fireEvent.change(ui.getByLabelText('Every (seconds)'), { target: { value: '120' } });
    fireEvent.mouseDown(ui.getByRole('tab', { name: 'Existing session' }), { button: 0, ctrlKey: false });
    await chooseTarget(ui, 'Sleeping session (asleep)');
    fireEvent.submit(ui.getByRole('form'));
    await waitFor(() =>
      expect(session.create).toHaveBeenCalledWith({
        body: {
          title: 'Scheduled via sheet',
          prompt: 'Do this later',
          schedule: { kind: 'interval', seconds: 120 },
          target: { kind: 'existingSession', sessionId: 's' },
        },
      }),
    );
    await ui.findByText('Review changes');
    fireEvent.click(ui.getByRole('button', { name: 'New event' }));
    fireEvent.click(ui.getByRole('button', { name: 'Cancel' }));
    expect(ui.queryByRole('form')).toBeNull();
    expect(session.create).toHaveBeenCalledTimes(1);
  });
  it('edits once and cron fields and shows validation failures without sending a request', async () => {
    vi.spyOn(Intl, 'supportedValuesOf').mockReturnValue(['America/New_York', 'Europe/London', 'Asia/Tokyo']);
    const { api, session } = setup();
    const ui = renderWorkflow(api);
    await ui.findByText('Review changes');
    fireEvent.click(ui.getByRole('button', { name: 'New event' }));
    fireEvent.change(ui.getByLabelText('Title'), { target: { value: 'Once task' } });
    fireEvent.change(ui.getByLabelText('What should Po do?'), { target: { value: 'Later' } });
    fireEvent.change(ui.getByLabelText('Date'), { target: { value: '2000-01-01' } });
    fireEvent.change(ui.getByLabelText('Time'), { target: { value: '09:30' } });
    fireEvent.click(ui.getByRole('button', { name: 'Advanced options' }));
    fireEvent.keyDown(await ui.findByRole('combobox', { name: 'Timezone' }), { key: 'Enter' });
    fireEvent.click(await ui.findByRole('option', { name: 'UTC' }));
    await chooseTarget(ui, 'Work');
    fireEvent.submit(ui.getByRole('form'));
    await waitFor(() => expect(ui.getAllByRole('alert')[0].textContent).toContain('future'));
    expect(session.create).not.toHaveBeenCalled();
    fireEvent.mouseDown(ui.getByRole('tab', { name: 'Custom' }), { button: 0, ctrlKey: false });
    fireEvent.change(ui.getByLabelText('Cron expression'), { target: { value: '0 12 * * *' } });
    fireEvent.submit(ui.getByRole('form'));
    await waitFor(() =>
      expect(session.create).toHaveBeenCalledWith({
        body: expect.objectContaining({
          schedule: { kind: 'cron', expr: '0 12 * * *', tz: 'UTC' },
          target: { kind: 'newSession', workspaceId: 'w', cwd: '/work' },
        }),
      }),
    );
  });

  it('changes scope, navigates the calendar, and recovers a load error through the panel', async () => {
    const { api, session, workspace, global } = setup();
    session.list.mockRejectedValueOnce(new Error('Disconnected'));
    const ui = renderWorkflow(api);
    await ui.findByRole('button', { name: 'Try again' });
    fireEvent.click(ui.getByRole('button', { name: 'Try again' }));
    await ui.findByText('Review changes');
    const showFrom = async (name: string) => {
      fireEvent.keyDown(ui.getByRole('button', { name: 'Show events from' }), { key: 'Enter' });
      fireEvent.click(await ui.findByRole('menuitemradio', { name }));
    };
    expect(ui.getByText(/^This session · /)).toBeTruthy();
    await showFrom('Workspace');
    await waitFor(() => expect(workspace.list).toHaveBeenCalledTimes(1));
    await ui.findByText('Review changes');
    await showFrom('All');
    expect(ui.getByText('All workspaces and sessions on this host')).toBeTruthy();
    await waitFor(() => expect(global.list).toHaveBeenCalledTimes(1));
    await ui.findByText('Review changes');
    fireEvent.click(ui.getByRole('button', { name: 'Next week' }));
    await waitFor(() => expect(global.list).toHaveBeenCalledTimes(2));
    await ui.findByText('Review changes');
    fireEvent.click(ui.getByRole('button', { name: 'Previous week' }));
    await waitFor(() => expect(global.list).toHaveBeenCalledTimes(3));
    await ui.findByText('Review changes');
    const days = ui.getByLabelText('Days this week').querySelectorAll('button');
    fireEvent.click(Array.from(days).find((day) => day.getAttribute('aria-pressed') === 'false')!);
    await waitFor(() => expect(global.list).toHaveBeenCalledTimes(4));
    await ui.findByText('Review changes');
    fireEvent.click(ui.getByRole('button', { name: 'Today' }));
    await waitFor(() => expect(global.list).toHaveBeenCalledTimes(5));
    await ui.findByText('Review changes');
  });
  it('asks Po to change the open event and opens the new session on its host', async () => {
    const { api, session } = setup();
    const openSession = vi.fn();
    const ui = renderWorkflow(api, openSession);
    fireEvent.click(await ui.findByRole('button', { name: /Review changes/ }));
    expect(ui.getByRole('dialog').textContent).toContain('Event id');
    fireEvent.change(await ui.findByLabelText('Ask Po to change this event'), { target: { value: ' Move to 10:00 ' } });
    fireEvent.click(ui.getByRole('button', { name: 'Ask Po' }));
    await waitFor(() => expect(openSession).toHaveBeenCalledExactlyOnceWith('host/change'));
    expect(session.ask).toHaveBeenCalledWith({ params: { id: 'e' }, body: { request: 'Move to 10:00' } });
  });
  it('hides Ask Po when the host cannot open the new session', async () => {
    const { api } = setup();
    const ui = renderWorkflow(api);
    fireEvent.click(await ui.findByRole('button', { name: /Review changes/ }));
    await ui.findByRole('dialog');
    expect(ui.queryByLabelText('Ask Po to change this event')).toBeNull();
  });
  it('shows recent runs in the event details, loads more runs, and closes them', async () => {
    const { api, session } = setup();
    const ui = renderWorkflow(api);
    fireEvent.click(await ui.findByRole('button', { name: /Review changes/ }));
    await ui.findByRole('button', { name: 'More history' });
    expect(ui.getByRole('dialog').textContent).toContain('Succeeded');
    session.history.mockResolvedValueOnce({
      ok: true,
      data: { occurrences: [{ id: 'run-2', state: 'failed' }], cursor: undefined },
    });
    fireEvent.click(ui.getByRole('button', { name: 'More history' }));
    await waitFor(() => expect(ui.queryByRole('button', { name: 'More history' })).toBeNull());
    expect(session.history).toHaveBeenLastCalledWith({ params: { id: 'e' }, query: { cursor: 'next' } });
    expect(ui.getByRole('dialog').textContent).toContain('Failed');
    fireEvent.click(ui.getByRole('button', { name: 'Close event details' }));
    await waitFor(() => expect(ui.queryByRole('dialog')).toBeNull());
  });
  it('shows why runs could not load in the event details', async () => {
    const { api, session } = setup();
    session.history.mockResolvedValueOnce({ ok: false, error: 'History unavailable' } as never);
    const ui = renderWorkflow(api);
    fireEvent.click(await ui.findByRole('button', { name: /Review changes/ }));
    await waitFor(() => expect(ui.getByRole('dialog').textContent).toContain('Runs could not load.'));
    expect(ui.getByRole('dialog').textContent).not.toContain('History unavailable');
  });
  it('opens a run session through host navigation with its qualified host identity', async () => {
    const { api, session } = setup();
    session.history.mockResolvedValueOnce({
      ok: true,
      data: { occurrences: [{ id: 'run', state: 'succeeded', dueAt: Date.now(), sessionId: 'created' }] },
    } as never);
    const openSession = vi.fn();
    const ui = renderWorkflow(api, openSession);
    fireEvent.click(await ui.findByRole('button', { name: /Review changes/ }));
    fireEvent.click(await ui.findByRole('button', { name: 'Open run session' }));
    expect(openSession).toHaveBeenCalledExactlyOnceWith('host/created');
  });
});

it('keeps workflow/action, agent setup and the original cwd through ordinary edits', () => {
  const fields = {
    title: 'Updated title',
    prompt: '',
    kind: 'Interval',
    seconds: '300',
    date: '',
    time: '',
    expr: '',
    tz: 'UTC',
    targetKind: 'New session',
    targetId: 'w',
  };
  for (const execution of [
    { workflow: { key: 'daily', inputs: { topic: 'release' } } },
    { action: { launcherId: 'sync', input: { dry: true } } },
  ]) {
    const original = event({
      prompt: undefined,
      ...execution,
      assignment: { profile: 'careful' },
      target: { kind: 'newSession', workspaceId: 'w', cwd: '/work/nested' },
    });
    const input = calendarInput(fields, targets, original);
    expect(input).toMatchObject({ ...execution, assignment: original.assignment, target: original.target });
    expect(input).not.toHaveProperty('prompt');
  }
});

it('schedules a new workflow event into a new session only', () => {
  const fields = {
    title: 'Weekly notes',
    prompt: ' Keep it short ',
    executionKind: 'Workflow' as const,
    workflowKey: ' release-notes.workflow.yml ',
    kind: 'Cron',
    seconds: '300',
    date: '',
    time: '',
    expr: '0 9 * * 1',
    tz: 'UTC',
    targetKind: 'New session',
    targetId: 'w',
  };
  expect(calendarInput(fields, targets)).toEqual({
    title: 'Weekly notes',
    schedule: { kind: 'cron', expr: '0 9 * * 1', tz: 'UTC' },
    target: { kind: 'newSession', workspaceId: 'w', cwd: '/work' },
    workflow: { key: 'release-notes.workflow.yml', prompt: 'Keep it short' },
  });
  expect(() => calendarInput({ ...fields, workflowKey: ' ' }, targets)).toThrow('workflow key');
  expect(() => calendarInput({ ...fields, targetKind: 'Existing session', targetId: 's' }, targets)).toThrow(
    'new session',
  );
});
it('hides Edit for a plugin-managed event while keeping its control actions', async () => {
  const { api, session } = setup();
  session.list.mockResolvedValue({
    ok: true,
    data: { events: [event({ source: { packageName: 'plugin', externalId: 'external' } })], cursor: undefined },
  });
  transport.current = api;
  const ui = renderWorkflow(api);
  await ui.findByText('Review changes');
  fireEvent.click(ui.getByRole('button', { name: /Review changes/u }));
  expect((await ui.findByRole('dialog')).textContent).toMatch(/Managed by\s*plugin/);
  expect(ui.getByRole('button', { name: 'Run now' })).toBeTruthy();
  fireEvent.keyDown(ui.getByRole('button', { name: 'More actions' }), { key: 'Enter' });
  await ui.findByRole('menu');
  expect(ui.queryByRole('menuitem', { name: 'Edit event' })).toBeNull();
  for (const name of ['Pause', 'Cancel event']) expect(ui.getByRole('menuitem', { name })).toBeTruthy();
});

it('shows a finished event without actions', async () => {
  const { api, session } = setup();
  session.list.mockResolvedValue({ ok: true, data: { events: [event({ status: 'cancelled' })], cursor: undefined } });
  transport.current = api;
  const ui = renderWorkflow(api);
  fireEvent.click(await ui.findByRole('button', { name: /Review changes/u }));
  await ui.findByRole('dialog');
  expect(ui.queryByRole('button', { name: 'Run now' })).toBeNull();
  expect(ui.queryByRole('button', { name: 'More actions' })).toBeNull();
});

it('updates an already mounted calendar card when the selected locale changes', () => {
  registerLocaleCatalog('zh-CN', {
    'calendar.interval.minutes': '每 {count} 分钟',
    'calendar.tool.scheduled': '已安排',
    'calendar.ui.runs': '运行',
    'calendar.ui.when': '时间',
    'calendar.runs.promptHere': '在此会话中发送提示',
  });
  const data = event({ schedule: { kind: 'interval', seconds: 300 } });
  const props: Parameters<typeof CalendarToolCard>[0] = {
    toolCallId: 'call',
    ...slotPropsFixture().props,
    toolName: 'calendar_schedule',
    args: {},
    result: { content: [], details: data },
    output: '',
    running: false,
    isError: false,
    sessionId: 's',
  };
  try {
    const ui = render(<CalendarToolCard {...props} />);
    expect(ui.container.textContent).toContain('Every 5 minutes');
    act(() => setLocale('zh-CN'));
    expect(ui.container.textContent).toContain('每 5 分钟');
    expect(ui.container.textContent).toContain('已安排');
    expect(ui.container.textContent).toContain('在此会话中发送提示');
    expect(ui.container.textContent).not.toContain('Every 5 minutes');
    act(() => setLocale('en'));
    expect(ui.container.textContent).toContain('Every 5 minutes');
  } finally {
    cleanup();
    resetLocaleForTests();
  }
});
