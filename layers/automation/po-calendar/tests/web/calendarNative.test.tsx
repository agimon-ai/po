import { formatMessage } from '@agimon-ai/po-core/locale';
import { createApiClient, registerLocaleCatalog, resetLocaleForTests, setLocale } from '@agimon-ai/po-core/native';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CalendarEventDetail } from '../../src/extensions/(frontend)/fill/_components/CalendarEventDetail.native';
import { memoryCalendarSnapshots } from '../../src/extensions/(frontend)/fill/_components/calendarFederation';
import {
  calendarAudience,
  CalendarFederationPage,
  usePersonalCalendar,
  type CalendarFederationPageProps,
} from '../../src/extensions/(frontend)/fill/_components/CalendarFederationPage.native';
import type { CalendarEditor } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/calendarEditor';
import type { CalendarPanelData } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/calendarView';
import { useCalendar as localizedUseCalendar } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/useCalendar';
import { CalendarOptions } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/CalendarOptions.native';
import { CalendarTarget } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/CalendarPanelView.native';
import { EventSheetTarget } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/EventSheetView.native';
import { routes } from '../../src/types/apiRoutes';
import type { CalendarEvent } from '../../src/types/calendar';
import type { CalendarTargetsView } from '../../src/types/calendarApi';
import { act, cleanup, fireEvent, render, waitFor } from './calendarDom';

const english = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(fallback, vars);
const useCalendar = (
  api: Parameters<typeof localizedUseCalendar>[0],
  sessionId: string,
  ...args: Parameters<typeof localizedUseCalendar> extends [unknown, unknown, unknown, ...infer Tail] ? Tail : never
) => localizedUseCalendar(api, sessionId, { locale: 'en', t: english }, ...args);

const transport = vi.hoisted(() => ({
  client: undefined as unknown,
  hosts: {} as Record<string, unknown>,
  revisionHosts: [] as readonly string[],
}));
vi.mock('../../generated/client.native', () => ({
  get api() {
    return transport.client;
  },
}));
vi.mock('../../src/extensions/(frontend)/fill/_components/nativeCalendarClient.native', () => ({
  calendarClientForHost: (hostId: string) => transport.hosts[hostId] ?? transport.client,
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/calendarRevision.native', () => ({
  useCalendarRevision: () => 0,
  useCalendarRevisions: (hostIds: readonly string[]) => {
    transport.revisionHosts = hostIds;
    return 0;
  },
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/calendarStyles.native', () => ({
  calendarStyles: {},
}));
vi.mock('../../src/extensions/workspaces/sessions/(frontend)/dock/_components/CalendarPanel.native', () => ({
  CalendarGlobalPage: () => null,
}));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => ({ row: () => ({}) }) },
}));
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  return Object.fromEntries(
    ['View', 'Text', 'ScrollView'].map((name) => [
      name,
      ({ children }: { children?: import('react').ReactNode }) =>
        createElement('div', name === 'ScrollView' ? { 'data-native-scroll': true } : {}, children),
    ]),
  );
});
vi.mock('@agimon-ai/po-native-components', async () => {
  const { createElement: h, createContext, useContext, Fragment } = await import('react');
  const TabsContext = createContext<((value: string) => void) | undefined>(undefined);
  type Props = {
    children?: import('react').ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    selected?: boolean;
    title?: import('react').ReactNode;
    trailing?: import('react').ReactNode;
    accessibilityLabel?: string;
    description?: string;
    open?: boolean;
    onValueChange?: (value: string) => void;
    options?: { value: string; label: string }[];
  };
  const wrapper = ({ children }: Props) => h('div', {}, children);
  return {
    Button: ({ children, onPress, disabled, accessibilityLabel }: Props) =>
      h('button', { onClick: onPress, disabled, 'aria-label': accessibilityLabel }, children),
    CheckIcon: () => null,
    CopyButton: ({ label }: { label?: string }) => h('button', { 'aria-label': `copy ${label ?? ''}`.trim() }),
    ChevronRightIcon: () => null,
    ChevronLeftIcon: () => null,
    ChevronDownIcon: () => null,
    ChevronUpIcon: () => null,
    TaskIcon: () => null,
    CalendarIcon: () => null,
    LockIcon: () => null,
    HostTag: ({ label }: { label: string }) => h('div', {}, label),
    HostFilter: ({
      hosts,
      onChange,
    }: {
      hosts: { id: string; label: string }[];
      onChange: (id: string | null) => void;
    }) =>
      h(
        'div',
        {},
        ...[{ id: '', label: 'All' }, ...hosts].map((host) =>
          h('button', { key: host.id, onClick: () => onChange(host.id || null) }, host.label),
        ),
      ),
    Badge: wrapper,
    StatusBadge: wrapper,
    Dialog: ({ children, open }: Props) => (open ? h('div', { role: 'dialog' }, children) : null),
    DialogContent: wrapper,
    DialogHeader: wrapper,
    DialogTitle: wrapper,
    DialogBody: wrapper,
    DialogDescription: wrapper,
    Panel: wrapper,
    SectionLabel: wrapper,
    SheetContent: ({ children, scrollable }: Props & { scrollable?: boolean }) =>
      h('div', { 'data-sheet-scroll': String(scrollable !== false) }, children),
    Sheet: ({ children, open }: Props) => (open ? h('div', { 'data-sheet-owner': true }, children) : null),
    SheetHeader: wrapper,
    SheetTitle: wrapper,
    SheetBody: wrapper,
    CtaCard: ({ title, description, action, onAction }: Props & { action: string; onAction: () => void }) =>
      h('div', {}, title, description, h('button', { onClick: onAction }, action)),
    SheetList: <T,>({
      data,
      keyExtractor,
      renderItem,
      ListHeaderComponent,
      ListFooterComponent,
    }: {
      data: readonly T[];
      keyExtractor: (item: T) => string;
      renderItem: (info: { item: T; index: number }) => import('react').ReactNode;
      ListHeaderComponent?: import('react').ReactNode;
      ListFooterComponent?: import('react').ReactNode;
    }) =>
      h(
        'div',
        {},
        ListHeaderComponent,
        ...data.map((item, index) => h(Fragment, { key: keyExtractor(item) }, renderItem({ item, index }))),
        ListFooterComponent,
      ),
    ListRow: ({ title, description, trailing, onPress, disabled, selected, accessibilityLabel }: Props) =>
      h(
        onPress ? 'button' : 'div',
        { onClick: onPress, disabled, 'aria-label': accessibilityLabel, 'aria-selected': selected },
        title,
        description,
        trailing,
      ),
    EmptyState: ({ title, action }: Props & { action?: { label: string; onAction: () => void } }) =>
      h('div', {}, title, action ? h('button', { onClick: action.onAction }, action.label) : null),
    Label: wrapper,
    Select: ({
      title,
      value,
      options,
      onValueChange,
    }: {
      title: string;
      value?: string;
      options: { value: string; label: string }[];
      onValueChange: (value: string) => void;
    }) =>
      h(
        'select',
        {
          'aria-label': title,
          value,
          onChange: (event: import('react').ChangeEvent<HTMLSelectElement>) => onValueChange(event.target.value),
        },
        options.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
      ),
    Input: ({
      accessibilityLabel,
      onChangeText,
      ...props
    }: {
      accessibilityLabel: string;
      onChangeText?: (value: string) => void;
      value?: string;
      defaultValue?: string;
    }) =>
      h('input', {
        'aria-label': accessibilityLabel,
        value: props.value,
        defaultValue: props.defaultValue,
        onChange: (event: import('react').ChangeEvent<HTMLInputElement>) => onChangeText?.(event.target.value),
      }),
    Textarea: ({
      accessibilityLabel,
      onChangeText,
      ...props
    }: {
      accessibilityLabel: string;
      onChangeText?: (value: string) => void;
      value?: string;
      defaultValue?: string;
    }) =>
      h('textarea', {
        'aria-label': accessibilityLabel,
        ...props,
        onChange: (event: import('react').ChangeEvent<HTMLTextAreaElement>) => onChangeText?.(event.target.value),
      }),
    Tabs: ({ children, onValueChange }: Props) => h(TabsContext.Provider, { value: onValueChange }, children),
    TabsList: wrapper,
    TabsTrigger: ({ children, value }: Props & { value: string }) => {
      const change = useContext(TabsContext);
      return h('button', { onClick: () => change?.(value) }, children);
    },
    SegmentedControl: ({ options, onValueChange }: Props) =>
      h(
        'div',
        {},
        ...options!.map((option) =>
          h('button', { key: option.value, onClick: () => onValueChange?.(option.value) }, option.label),
        ),
      ),
  };
});
const DAY_MS = 86_400_000;
const now = () => Date.parse('2026-10-22T12:00:00Z');
const principal = { issuer: 'issuer', subject: 'person' };
const event: CalendarEvent = {
  id: 'event',
  homeHostId: 'federation',
  title: 'Review work',
  prompt: 'Review',
  owner: { level: 'global', principal },
  target: { kind: 'existingSession', sessionId: 's' },
  schedule: { kind: 'interval', seconds: 300 },
  status: 'active',
  revision: 1,
  createdAt: 0,
  updatedAt: 0,
  nextDueAt: now(),
};
function fixture() {
  const host = {
    targets: vi.fn(async () => ({ ok: true, data: { owner: { level: 'global' }, workspaces: [], sessions: [] } })),
    list: vi.fn(async () => ({ ok: true, data: { events: [event], total: 1, matched: 1 } })),
    history: vi.fn(async () => ({ ok: true, data: { occurrences: [], cursor: 'next' } })),
    cancel: vi.fn(async () => ({ ok: true, data: { ...event, status: 'cancelled' } })),
    runNow: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    update: vi.fn(),
    create: vi.fn(),
  };
  const scoped = {
    ...host,
    list: vi.fn(host.list.getMockImplementation()!),
    targets: vi.fn(async (): Promise<{ ok: true; data: CalendarTargetsView }> => ({
      ok: true,
      data: { owner: { level: 'session', workspaceId: 'w', sessionId: 's' }, workspaces: [], sessions: [] },
    })),
  };
  const client = { host: host, workspace: vi.fn(() => scoped), session: vi.fn(() => scoped) };
  transport.client = client;
  return { client, host, scoped };
}
afterEach(() => {
  cleanup();
  transport.hosts = {};
});

describe('calendar page queries', () => {
  it('resolves scope names from the current session metadata, including a qualified session ID', async () => {
    const { client, scoped, host } = fixture();
    scoped.targets.mockResolvedValue({
      ok: true,
      data: {
        owner: { level: 'session', workspaceId: 'w', sessionId: 's' },
        workspaces: [{ id: 'w', name: 'Agiflow', path: '/repo', active: true }],
        sessions: [{ sessionId: 's', workspaceId: 'w', name: 'Marketing planning', asleep: false }],
      },
    });
    function Probe() {
      const model = useCalendar(client as unknown as Parameters<typeof useCalendar>[0], 'host/s');
      return (
        <div>
          <span>{model.data.session}</span>
          <span>{model.data.workspace}</span>
          <button onClick={() => model.actions.scope('Everything')}>Everything</button>
        </div>
      );
    }
    const view = render(<Probe />);
    expect(view.getByText('This session')).toBeDefined();
    expect(view.getByText('This workspace')).toBeDefined();
    await view.findByText('Marketing planning');
    expect(view.getByText('Agiflow')).toBeDefined();
    fireEvent.click(view.getByText('Everything'));
    await waitFor(() => expect(host.list).toHaveBeenCalledTimes(1));
    expect(view.getByText('Marketing planning')).toBeDefined();
    expect(view.getByText('Agiflow')).toBeDefined();
  });
  it('reads the chosen day and week in across-host page mode, and the page client keeps owning scope', async () => {
    const { client, host } = fixture();
    function Probe() {
      const model = useCalendar(
        client as unknown as Parameters<typeof useCalendar>[0],
        's',
        'page',
        undefined,
        undefined,
        0,
        undefined,
        undefined,
        now,
        true,
      );
      return (
        <div>
          <button onClick={() => model.actions.scope('Workspace')}>workspace</button>
          <button onClick={() => model.actions.day(0)}>monday</button>
          <button onClick={() => model.actions.week(1)}>next</button>
          <span>{model.state}</span>
        </div>
      );
    }
    const view = render(<Probe />);
    await waitFor(() => expect(host.list).toHaveBeenCalledTimes(1));
    const first = (host.list.mock.calls[0] as unknown as [{ query: { from: number; to: number } }])[0].query;
    expect(first.to - first.from).toBe(DAY_MS);
    // Page mode never opens an owner session: the across-host client turns the chosen scope into its owner.
    fireEvent.click(view.getByText('workspace'));
    await waitFor(() => expect(host.list).toHaveBeenCalledTimes(2));
    expect(client.session).not.toHaveBeenCalled();
    fireEvent.click(view.getByText('monday'));
    await waitFor(() => expect(host.list).toHaveBeenCalledTimes(3));
    const monday = (host.list.mock.calls[2] as unknown as [{ query: { from: number } }])[0].query.from;
    expect(new Date(monday).getDay()).toBe(1);
    fireEvent.click(view.getByText('next'));
    await waitFor(() => expect(host.list).toHaveBeenCalledTimes(4));
    const next = (host.list.mock.calls[3] as unknown as [{ query: { from: number } }])[0].query.from;
    expect(next - monday).toBe(7 * DAY_MS);
  });

  it('keeps the upcoming query for the single-host page that does not opt into days', async () => {
    const { client, host } = fixture();
    function Probe() {
      useCalendar(
        client as unknown as Parameters<typeof useCalendar>[0],
        '',
        'page',
        undefined,
        undefined,
        0,
        undefined,
        undefined,
        now,
      );
      return null;
    }
    render(<Probe />);
    await waitFor(() => expect(host.list).toHaveBeenCalledTimes(1));
    const query = (host.list.mock.calls[0] as unknown as [{ query: { from: number; to: number } }])[0].query;
    expect(query.to - query.from).toBeGreaterThan(DAY_MS);
  });
});

describe('federated detail navigation', () => {
  it('opens a detail route, preserves history paging, and cancels rather than deletes the event', async () => {
    const { host } = fixture();
    const push = vi.fn();
    const slot = slotPropsFixture();
    const view = render(
      <CalendarFederationPage
        {...slot.props}
        now={now}
        host={{
          hostId: 'pairing',
          connectedHosts: [{ hostId: 'pairing', label: 'Phone label', person: principal, connected: true }],
        }}
        hostIdentity={{ pairing: { federationHostId: 'federation', label: 'Studio Mac' } }}
        onPushDetail={push}
      />,
    );
    await waitFor(() => expect(view.getByText('Review work')).toBeTruthy());
    fireEvent.click(view.getByText('Review work'));
    expect(push).toHaveBeenCalledWith('federation/event');
    await waitFor(() => expect(view.getByText('Runs on', { exact: false })).toBeTruthy());
    await waitFor(() => expect(view.getByText('More history')).toBeTruthy());
    fireEvent.click(view.getByText('More history'));
    await waitFor(() => expect(host.history).toHaveBeenCalledTimes(2));
    expect(host.history).toHaveBeenLastCalledWith({ params: { id: 'event' }, query: { cursor: 'next' } });
    expect(view.queryByText('Delete event')).toBeNull();
    // Cancel sits in More actions, so the one primary stays the state-aware action.
    await waitFor(() =>
      expect((view.getByRole('button', { name: 'More actions' }) as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(view.getByRole('button', { name: 'More actions' }));
    fireEvent.click(view.getByRole('button', { name: 'Cancel event' }));
    // Cancel asks first; the dialog's own Cancel event confirms.
    expect(host.cancel).not.toHaveBeenCalled();
    fireEvent.click(view.getAllByRole('button', { name: 'Cancel event' }).at(-1)!);
    await waitFor(() => expect(host.cancel).toHaveBeenCalledWith({ params: { id: 'event' } }));
  });

  it('loads history and cancels on the event home host without the owner session', async () => {
    const { host } = fixture();
    host.list.mockResolvedValue({ ok: true, data: { events: [], total: 0, matched: 0 } });
    const ownedEvent: CalendarEvent = {
      ...event,
      owner: { level: 'session', workspaceId: 'w', sessionId: 'missing-session' },
      target: { kind: 'newSession', workspaceId: 'w', cwd: '/work' },
    };
    const sessionAddress = vi.fn((id: string) => {
      throw new Error(`Workspace is unavailable for session '${id}'.`);
    });
    const eventPath = '/api/plugins/calendar/events/event';
    const historyPath = `${eventPath}/history`;
    const request = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith('/api/plugins/calendar/events?')) {
        return Response.json({ events: [ownedEvent], total: 1, matched: 1 });
      }
      if (path === historyPath) return Response.json({ occurrences: [], cursor: 'next' });
      if (path === `${historyPath}?cursor=next`) return Response.json({ occurrences: [] });
      if (path === eventPath && init?.method === 'DELETE') return Response.json({ ...ownedEvent, status: 'cancelled' });
      return new Response(null, { status: 404 });
    });
    transport.hosts.pairing = createApiClient(routes, {
      scopes: ['host', 'workspace', 'session'],
      basePath: 'calendar',
      transport: request,
      sessionAddress,
    });
    const view = render(
      <CalendarFederationPage
        {...slotPropsFixture().props}
        now={now}
        host={{
          hostId: 'other',
          connectedHosts: [
            { hostId: 'other', label: 'Other', person: principal, connected: true },
            { hostId: 'pairing', label: 'Phone label', person: principal, connected: true },
          ],
        }}
        hostIdentity={{
          other: { federationHostId: 'other-federation', label: 'Other' },
          pairing: { federationHostId: 'federation', label: 'Studio Mac' },
        }}
      />,
    );
    fireEvent.click(await view.findByText('Review work'));
    fireEvent.click(await view.findByText('More history'));
    expect(request).toHaveBeenCalledWith(historyPath, { method: 'GET' });
    await waitFor(() => expect(request).toHaveBeenCalledWith(`${historyPath}?cursor=next`, { method: 'GET' }));
    fireEvent.click(view.getByRole('button', { name: 'More actions' }));
    fireEvent.click(view.getByRole('button', { name: 'Cancel event' }));
    fireEvent.click(view.getAllByRole('button', { name: 'Cancel event' }).at(-1)!);
    await waitFor(() => expect(request).toHaveBeenCalledWith(eventPath, { method: 'DELETE' }));
    expect(sessionAddress).not.toHaveBeenCalled();
    expect(host.history).not.toHaveBeenCalled();
    expect(host.cancel).not.toHaveBeenCalled();
  });
});

it('keeps offline last-known events visible but disables every detail mutation', async () => {
  const { host: hostApi } = fixture();
  const slot = slotPropsFixture();
  const storage = memoryCalendarSnapshots();
  const props = {
    ...slot.props,
    now,
    snapshotStorage: storage,
    hostIdentity: { pairing: { federationHostId: 'federation', label: 'Studio Mac' } },
  };
  const host = { hostId: 'pairing', label: 'Phone', person: principal, connected: true };
  const view = render(<CalendarFederationPage {...props} host={{ hostId: 'pairing', connectedHosts: [host] }} />);
  await waitFor(() => expect(view.getByText('Review work')).toBeTruthy());
  view.rerender(
    <CalendarFederationPage {...props} host={{ hostId: 'pairing', connectedHosts: [{ ...host, connected: false }] }} />,
  );
  await waitFor(() => expect(view.getByText('Last known · Read-only')).toBeTruthy());
  fireEvent.click(view.getByText('Review work'));
  // Every mutation, including those in More actions, sits behind these two disabled controls.
  expect((view.getByRole('button', { name: 'Edit event' }) as HTMLButtonElement).disabled).toBe(true);
  expect((view.getByRole('button', { name: 'More actions' }) as HTMLButtonElement).disabled).toBe(true);
  expect(hostApi.history).not.toHaveBeenCalled();
  expect(hostApi.cancel).not.toHaveBeenCalled();
});

const panelData: CalendarPanelData = {
  timezone: 'UTC',
  workspace: 'Work',
  session: 'Review session',
  days: ['Mon 19', 'Thu 22'],
  selectedDay: 1,
  events: [
    {
      id: 'reviews',
      time: '12:00',
      title: 'Review pull requests',
      prompt: 'Review changes',
      schedule: 'Every 300s',
      target: 'Review session',
      owner: 'Session',
      status: 'active',
      hostLabel: 'Studio',
      assignment: 'Careful',
    },
    {
      id: 'inbox',
      time: '13:00',
      title: 'Inbox',
      prompt: 'Check mail',
      schedule: 'Daily',
      target: 'Work',
      owner: 'Workspace',
      status: 'paused',
      source: 'mail',
    },
    {
      id: 'global',
      time: '14:00',
      title: 'Global work',
      prompt: 'Work',
      schedule: 'Daily',
      target: 'Work',
      owner: 'Global',
      status: 'active',
      readOnly: true,
    },
  ],
};

describe('native event editor', () => {
  it('switches local owner, schedule and target controls and shows unsaved validation', () => {
    const view = render(<EventSheetTarget fixture={panelData} invalid />);
    expect((view.getByLabelText('Title') as HTMLInputElement).value).toBe('Prepare release notes');
    expect(view.getByText('Choose a time in the future. Your event has not been saved.')).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'Workspace' }));
    expect(view.getByText('Workspace · Work')).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'Global' }));
    expect(view.getByText('Host · All workspaces')).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'Interval' }));
    expect((view.getByLabelText('Every, seconds') as HTMLInputElement).value).toBe('300');
    fireEvent.click(view.getByRole('button', { name: 'Custom' }));
    expect(view.getByLabelText('Cron expression')).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'Existing session' }));
    expect(view.getByRole('button', { name: 'Review session' })).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'Once' }));
    expect((view.getByLabelText('Date, year-month-day') as HTMLInputElement).value).toBe('2026-10-22');
    expect((view.getByLabelText('Time, hours and minutes') as HTMLInputElement).value).toBe('14:30');
  });

  it('binds every editable field, target choice, save and close to the editor', () => {
    const editor: CalendarEditor = {
      owner: 'Workspace',
      busy: false,
      error: 'Save denied',
      fields: {
        title: 'Task',
        prompt: 'Do work',
        kind: 'Once',
        date: '2026-10-23',
        time: '09:00',
        seconds: '120',
        expr: '* * * * *',
        tz: 'UTC',
        targetKind: 'New session',
        targetId: 'w',
      },
      choices: [
        { id: 'w', name: 'Work' },
        { id: 's', name: 'Other session' },
      ],
      set: vi.fn(),
      save: vi.fn(),
      close: vi.fn(),
    };
    const view = render(<EventSheetTarget fixture={panelData} editor={editor} edit />);
    expect(view.getByText('Save denied')).toBeTruthy();
    expect(view.queryByLabelText('Timezone')).toBeNull();
    fireEvent.click(view.getByText('Advanced options'));
    for (const [label, field, value] of [
      ['Title', 'title', 'New title'],
      ['What should Po do?', 'prompt', 'New prompt'],
      ['Date, year-month-day', 'date', '2026-10-24'],
      ['Time, hours and minutes', 'time', '10:30'],
      ['Timezone', 'tz', 'Europe/Paris'],
    ]) {
      fireEvent.change(view.getByLabelText(label), { target: { value } });
      expect(editor.set).toHaveBeenLastCalledWith(field, value);
    }
    fireEvent.click(view.getByRole('button', { name: 'Interval' }));
    expect(editor.set).toHaveBeenLastCalledWith('kind', 'Interval');
    view.rerender(
      <EventSheetTarget
        fixture={panelData}
        editor={{ ...editor, fields: { ...editor.fields, kind: 'Interval' } }}
        edit
      />,
    );
    fireEvent.change(view.getByLabelText('Every, seconds'), { target: { value: '600' } });
    expect(editor.set).toHaveBeenLastCalledWith('seconds', '600');
    fireEvent.click(view.getByRole('button', { name: 'Custom' }));
    expect(editor.set).toHaveBeenLastCalledWith('kind', 'Cron');
    view.rerender(
      <EventSheetTarget
        fixture={panelData}
        editor={{ ...editor, fields: { ...editor.fields, kind: 'Cron', targetKind: 'Existing session' } }}
        edit
      />,
    );
    fireEvent.change(view.getByLabelText('Cron expression'), { target: { value: '0 9 * * *' } });
    expect(editor.set).toHaveBeenLastCalledWith('expr', '0 9 * * *');
    fireEvent.click(view.getByRole('button', { name: 'New session' }));
    expect(editor.set).toHaveBeenLastCalledWith('targetKind', 'New session');
    fireEvent.click(view.getByRole('button', { name: 'Other session' }));
    expect(editor.set).toHaveBeenLastCalledWith('targetId', 's');
    fireEvent.click(view.getByRole('button', { name: 'Save changes' }));
    expect(editor.save).toHaveBeenCalledOnce();
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    expect(editor.close).toHaveBeenCalledOnce();
    view.rerender(
      <EventSheetTarget
        fixture={panelData}
        editor={{ ...editor, busy: true, error: undefined, execution: 'Workflow: daily', assignment: 'Careful' }}
        edit
      />,
    );
    expect(view.queryByLabelText('What should Po do?')).toBeNull();
    expect(view.getByText('Workflow: daily (read-only)')).toBeTruthy();
    expect(view.getByText('Agent setup (read-only): Careful')).toBeTruthy();
    expect((view.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled).toBe(true);
    expect(view.queryByText('Save denied')).toBeNull();
  });
});

function panelActions() {
  return {
    busy: false,
    scope: vi.fn(),
    day: vi.fn(),
    week: vi.fn(),
    today: vi.fn(),
    create: vi.fn(),
    retry: vi.fn(),
    event: vi.fn(),
  };
}
describe('native calendar panel', () => {
  it.each([
    ['loading', 'Loading your schedule…'],
    ['error', 'Calendar could not load.'],
    ['denied', 'This calendar is not available'],
    ['empty', 'Nothing scheduled'],
  ] as const)('renders the %s state without hiding recovery information', (state, message) => {
    const actions = panelActions();
    const view = render(<CalendarTarget fixture={panelData} state={state} actions={actions} />);
    expect(view.getByText(message)).toBeTruthy();
    if (state === 'error') {
      fireEvent.click(view.getByRole('button', { name: 'Try again' }));
      expect(actions.retry).toHaveBeenCalledOnce();
    }
    // The fixture shows a wider level, so denied offers the session calendar instead of a retry.
    if (state === 'denied') {
      fireEvent.click(view.getByRole('button', { name: 'Show this session' }));
      expect(actions.scope).toHaveBeenCalledWith('Session');
    }
  });

  it('filters local scopes, opens an event in place and clears it on day changes', () => {
    const open = vi.fn();
    const view = render(<CalendarTarget fixture={panelData} onOpenEvent={open} />);
    expect(view.queryByText('Global work')).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Calendar options' }));
    fireEvent.click(view.getByRole('button', { name: 'Scope, Workspace' }));
    fireEvent.click(view.getByRole('button', { name: 'Session, Choose one session' }));
    fireEvent.click(view.getByRole('button', { name: 'Done' }));
    expect(view.queryByText('Inbox')).toBeNull();
    fireEvent.click(view.getByRole('button', { name: /Review pull requests/ }));
    expect(open).toHaveBeenLastCalledWith('reviews');
    // Details replace the list; nothing expands inline.
    expect(view.queryByRole('button', { name: 'Edit event' })).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Calendar options' }));
    fireEvent.click(view.getByRole('button', { name: 'Scope, Session' }));
    fireEvent.click(view.getByRole('button', { name: 'All, All workspaces and sessions' }));
    fireEvent.click(view.getByRole('button', { name: 'Done' }));
    fireEvent.click(view.getByRole('button', { name: /Inbox/ }));
    expect(open).toHaveBeenCalledTimes(2);
    fireEvent.click(view.getByRole('button', { name: /Mon/ }));
    expect(view.getByText('Nothing scheduled')).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'Today' }));
    expect(view.getByText('Inbox')).toBeTruthy();
  });

  it('dispatches navigation, creation, paging and opening an event', () => {
    const actions = panelActions();
    const more = vi.fn();
    const open = vi.fn();
    const view = render(
      <CalendarTarget
        fixture={{ ...panelData, range: 'This week' }}
        actions={actions}
        onMore={more}
        onOpenEvent={open}
        header={<span>Host status</span>}
      />,
    );
    fireEvent.click(view.getByRole('button', { name: /Review pull requests/ }));
    expect(open).toHaveBeenCalledWith('reviews');
    expect(actions.event).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole('button', { name: 'Calendar options' }));
    fireEvent.click(view.getByRole('button', { name: 'New event' }));
    expect(actions.create).toHaveBeenCalledOnce();
    fireEvent.click(view.getByRole('button', { name: 'Previous week' }));
    fireEvent.click(view.getByRole('button', { name: 'Next week' }));
    expect(actions.week.mock.calls).toEqual([[-1], [1]]);
    fireEvent.click(view.getByRole('button', { name: 'Today' }));
    expect(actions.today).toHaveBeenCalledOnce();
    fireEvent.click(view.getByRole('button', { name: /Mon/ }));
    expect(actions.day).toHaveBeenCalledWith(0);
    fireEvent.click(view.getByRole('button', { name: 'Calendar options' }));
    fireEvent.click(view.getByRole('button', { name: 'Scope, Workspace' }));
    fireEvent.click(view.getByRole('button', { name: 'All, All workspaces and sessions' }));
    fireEvent.click(view.getByRole('button', { name: 'Done' }));
    expect(actions.scope).toHaveBeenCalledWith('Everything');
    fireEvent.click(view.getByRole('button', { name: 'Load more' }));
    expect(more).toHaveBeenCalledOnce();
    open.mockClear();
    view.rerender(
      <CalendarTarget
        fixture={panelData}
        actions={{ ...actions, busy: true }}
        allowCreate={false}
        onOpenEvent={open}
      />,
    );
    fireEvent.click(view.getByRole('button', { name: 'Calendar options' }));
    expect(view.queryByRole('button', { name: 'New event' })).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Done' }));
    fireEvent.click(view.getByRole('button', { name: /Inbox/ }));
    expect(open).toHaveBeenCalledWith('inbox');
    view.rerender(<CalendarTarget fixture={{ ...panelData, events: [] }} actions={actions} />);
    expect(view.getByText('Nothing scheduled')).toBeTruthy();
    // The empty card carries New event, so the header drops its duplicate primary.
    expect(view.getAllByRole('button', { name: 'New event' })).toHaveLength(1);
  });
});

it('leads event details with one state-aware action and keeps the rest in More actions', () => {
  const onAction = vi.fn();
  const history = { occurrences: [] };
  const view = render(
    <CalendarEventDetail event={{ ...event, status: 'paused' }} history={history} onAction={onAction} />,
  );
  // Paused leads with Resume, which toggles through pause; editing moves into the menu.
  fireEvent.click(view.getByRole('button', { name: 'Resume' }));
  fireEvent.click(view.getByRole('button', { name: 'More actions' }));
  expect(view.queryByRole('button', { name: 'Pause' })).toBeNull();
  // Each choice closes the menu, so it reopens per action.
  for (const name of ['Edit event', 'Run now', 'Cancel event']) {
    if (!view.queryByRole('button', { name })) fireEvent.click(view.getByRole('button', { name: 'More actions' }));
    fireEvent.click(view.getByRole('button', { name }));
  }
  expect(onAction.mock.calls).toEqual([['pause'], ['edit'], ['runNow'], ['cancel']]);
  // A plugin's event cannot be edited, so Run now leads and Edit is nowhere.
  view.rerender(
    <CalendarEventDetail
      event={{ ...event, source: { packageName: 'mail', externalId: 'x' } }}
      history={history}
      onAction={onAction}
    />,
  );
  expect(view.getByRole('button', { name: 'Run now' })).toBeTruthy();
  expect(view.queryByRole('button', { name: 'Edit event' })).toBeNull();
});

it('shows a finished event with its last run and run outcomes, and no actions', () => {
  const onOpenRun = vi.fn();
  const run = { eventId: 'event', revision: 1, skippedCount: 0, createdAt: 0, updatedAt: 0 };
  const view = render(
    <CalendarEventDetail
      event={{ ...event, status: 'cancelled', nextDueAt: null }}
      history={{
        occurrences: [
          { ...run, id: 'r1', dueAt: now(), state: 'failed', error: 'Disk full' },
          { ...run, id: 'r2', dueAt: now(), state: 'succeeded', sessionId: 'run-session' },
          { ...run, id: 'r3', dueAt: now(), state: 'running', summary: 'Halfway' },
        ],
        cursor: 'more',
      }}
      onAction={vi.fn()}
      onAsk={vi.fn()}
      onOpenRun={onOpenRun}
    />,
  );
  expect(view.getByText(/Last run/)).toBeTruthy();
  expect(view.queryByRole('button', { name: 'More actions' })).toBeNull();
  expect(view.queryByLabelText('Ask Po to change this event')).toBeNull();
  expect(view.getByText(/Disk full/)).toBeTruthy();
  expect(view.getByText(/Halfway/)).toBeTruthy();
  fireEvent.click(view.getByRole('button', { name: 'Open run session' }));
  expect(onOpenRun).toHaveBeenCalledWith('run-session');
});

it('offers Edit for an auto-paused event and hands an Ask Po request off once', async () => {
  const onAction = vi.fn();
  const onAsk = vi.fn().mockRejectedValueOnce(new Error('raw')).mockResolvedValueOnce(undefined);
  const onBack = vi.fn();
  const view = render(
    <CalendarEventDetail
      event={{ ...event, status: 'paused', pauseReason: 'target-missing' }}
      history={{ occurrences: [] }}
      onAction={onAction}
      onAsk={onAsk}
      onBack={onBack}
    />,
  );
  expect(view.getByText(/Po paused this event/)).toBeTruthy();
  fireEvent.click(view.getAllByRole('button', { name: 'Edit event' })[0]!);
  expect(onAction).toHaveBeenCalledWith('edit');
  const ask = view.getByLabelText('Ask Po to change this event');
  fireEvent.change(ask, { target: { value: 'Move to 10:00' } });
  fireEvent.click(view.getByRole('button', { name: 'Ask Po' }));
  // The raw reason never reaches the person.
  expect(await view.findByText('Po could not start the change. Try again.')).toBeTruthy();
  expect(view.queryByText('raw')).toBeNull();
  fireEvent.click(view.getByRole('button', { name: 'Ask Po' }));
  expect(await view.findByText('Po opened a new session to make the change.')).toBeTruthy();
  expect(onAsk).toHaveBeenLastCalledWith('Move to 10:00');
  fireEvent.click(view.getByRole('button', { name: 'Back to calendar' }));
  expect(onBack).toHaveBeenCalledOnce();
});

describe('personal calendar filters and permission changes', () => {
  it('filters by authoritative host identity, opens scope pickers and queries the selected owner', async () => {
    const a = fixture();
    const b = fixture();
    b.host.list.mockResolvedValue({
      ok: true,
      data: { events: [{ ...event, id: 'b-event', homeHostId: 'b', title: 'Remote work' }], total: 1, matched: 1 },
    });
    transport.hosts = { pairing: a.client, remote: b.client };
    const view = render(
      <CalendarFederationPage
        {...slotPropsFixture().props}
        now={now}
        host={{
          hostId: 'pairing',
          connectedHosts: [
            { hostId: 'pairing', label: 'Phone', person: principal, connected: true },
            { hostId: 'remote', label: 'Remote', person: principal, connected: true },
          ],
        }}
        hostIdentity={{
          pairing: { federationHostId: 'federation', label: 'Studio Mac' },
          remote: { federationHostId: 'b', label: 'Office' },
        }}
        availableWorkspaces={[
          { id: 'work-choice', name: 'Chosen workspace', federationHostId: 'federation', workspaceId: 'w' },
        ]}
        availableSessions={[
          {
            id: 'session-choice',
            name: 'Chosen session',
            federationHostId: 'federation',
            workspaceId: 'w',
            sessionId: 's',
          },
        ]}
      />,
    );
    await view.findByText('Remote work');
    expect(view.getByText('Review work')).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'Calendar options' }));
    fireEvent.click(view.getByRole('button', { name: 'Computers, All computers' }));
    fireEvent.click(view.getByRole('button', { name: 'Studio Mac, Connected' }));
    await waitFor(() => expect(view.queryByText('Remote work')).toBeNull());
    fireEvent.click(view.getByRole('button', { name: 'Scope, All' }));
    fireEvent.click(view.getByRole('button', { name: 'Workspace, Choose a workspace and its sessions' }));
    fireEvent.click(view.getByRole('button', { name: 'Chosen workspace, Studio Mac' }));
    await waitFor(() => expect(a.client.workspace).toHaveBeenCalledWith('w'));
    await view.findByText('Review work');
    fireEvent.click(view.getByRole('button', { name: 'Scope, Workspace' }));
    fireEvent.click(view.getByRole('button', { name: 'Session, Choose one session' }));
    fireEvent.click(view.getByRole('button', { name: 'Chosen session, Studio Mac' }));
    await waitFor(() => expect(a.client.session).toHaveBeenCalledWith('s'));
    await view.findByText('Review work');
    fireEvent.click(view.getByRole('button', { name: 'Computers, Studio Mac' }));
    fireEvent.click(view.getByRole('button', { name: 'All computers, Combine events in one calendar' }));
    await view.findByText('Remote work');
  });

  it('shows empty scope pickers and returns from detail without a shell route', async () => {
    fixture();
    const close = vi.fn();
    const view = render(
      <CalendarFederationPage
        {...slotPropsFixture().props}
        now={now}
        onCloseDetail={close}
        host={{
          hostId: 'pairing',
          connectedHosts: [{ hostId: 'pairing', label: 'Phone', person: principal, connected: true }],
        }}
        hostIdentity={{ pairing: { federationHostId: 'federation', label: 'Studio Mac' } }}
      />,
    );
    await view.findByText('Review work');
    fireEvent.click(view.getByRole('button', { name: 'Calendar options' }));
    expect(view.queryByRole('button', { name: /Computers,/ })).toBeNull();
    expect(view.queryByRole('button', { name: /Create on,/ })).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Scope, All' }));
    fireEvent.click(view.getByRole('button', { name: 'Workspace, Choose a workspace and its sessions' }));
    expect(view.getByText('No available workspaces.')).toBeTruthy();
    expect(view.queryByRole('button', { name: 'No available workspaces.' })).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Back to show events' }));
    fireEvent.click(view.getByRole('button', { name: 'Session, Choose one session' }));
    expect(view.getByText('No available sessions.')).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'Done' }));
    fireEvent.click(view.getByText('Review work'));
    await view.findByText('No runs yet.');
    fireEvent.click(view.getByRole('button', { name: 'Back to calendar' }));
    expect(close).toHaveBeenCalledOnce();
    expect(view.queryByText('Recent runs')).toBeNull();
    expect(view.getByText('Review work')).toBeTruthy();
  });

  it('purges last-known rows after permission denial and never restores them offline', async () => {
    const { host: hostApi } = fixture();
    const storage = memoryCalendarSnapshots();
    const remove = vi.spyOn(storage, 'remove');
    const host = { hostId: 'pairing', label: 'Phone', person: principal, connected: true };
    const props = {
      ...slotPropsFixture().props,
      now,
      snapshotStorage: storage,
      hostIdentity: { pairing: { federationHostId: 'federation', label: 'Studio Mac' } },
    };
    const view = render(<CalendarFederationPage {...props} host={{ hostId: 'pairing', connectedHosts: [host] }} />);
    await view.findByText('Review work');
    view.rerender(
      <CalendarFederationPage
        {...props}
        host={{ hostId: 'pairing', connectedHosts: [{ ...host, connected: false }] }}
      />,
    );
    await view.findByText('Last known · Read-only');
    hostApi.list.mockResolvedValue({ ok: false, status: 403, error: 'Denied' } as never);
    view.rerender(<CalendarFederationPage {...props} host={{ hostId: 'pairing', connectedHosts: [host] }} />);
    await view.findByText('Studio Mac · Not shared', { exact: false });
    expect(view.queryByText('Review work')).toBeNull();
    expect(remove).toHaveBeenCalled();
    view.rerender(
      <CalendarFederationPage
        {...props}
        host={{ hostId: 'pairing', connectedHosts: [{ ...host, connected: false }] }}
      />,
    );
    await view.findByText('Studio Mac · Unavailable', { exact: false });
    expect(view.queryByText('Review work')).toBeNull();
  });
});

describe('one calendar over several paired computers', () => {
  // Unlinked hubs claim no account and call every event's home 'local'.
  const unlinkedEvent = (title: string): CalendarEvent => ({
    ...event,
    homeHostId: 'local',
    title,
    owner: { level: 'global' },
  });
  const twoUnlinked = (aConnected = true) => {
    const a = fixture();
    const b = fixture();
    a.host.list.mockResolvedValue({ ok: true, data: { events: [unlinkedEvent('A work')], total: 1, matched: 1 } });
    b.host.list.mockResolvedValue({ ok: true, data: { events: [unlinkedEvent('B work')], total: 1, matched: 1 } });
    transport.hosts = { 'pair-a': a.client, 'pair-b': b.client };
    const props: CalendarFederationPageProps = {
      now,
      hostIdentity: {},
      host: {
        hostId: 'pair-a',
        connectedHosts: [
          { hostId: 'pair-a', label: 'MacBook Pro', connected: aConnected },
          { hostId: 'pair-b', label: 'Studio Mac', connected: true },
        ],
      },
    };
    return { a, b, props };
  };

  it('keeps a computer on another account, and its scopes, out of the calendar', async () => {
    const mine = fixture();
    const theirs = fixture();
    theirs.host.list.mockResolvedValue({
      ok: true,
      data: { events: [{ ...event, homeHostId: 'their', title: 'Their work' }], total: 1, matched: 1 },
    });
    transport.hosts = { pairing: mine.client, other: theirs.client };
    const view = render(
      <CalendarFederationPage
        {...slotPropsFixture().props}
        now={now}
        host={{
          hostId: 'pairing',
          connectedHosts: [
            { hostId: 'pairing', label: 'Phone', person: principal, connected: true },
            { hostId: 'other', label: 'Other', person: { ...principal, subject: 'someone-else' }, connected: true },
          ],
        }}
        hostIdentity={{
          pairing: { federationHostId: 'federation', label: 'Studio Mac' },
          other: { federationHostId: 'their', label: 'Their Mac' },
        }}
        availableWorkspaces={[
          { id: 'mine', name: 'My workspace', federationHostId: 'federation', workspaceId: 'w' },
          { id: 'theirs', name: 'Their workspace', federationHostId: 'their', workspaceId: 'x' },
        ]}
      />,
    );
    await view.findByText('Review work');
    expect(view.queryByText('Their work')).toBeNull();
    expect(theirs.host.list).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole('button', { name: 'Calendar options' }));
    fireEvent.click(view.getByRole('button', { name: 'Scope, All' }));
    fireEvent.click(view.getByRole('button', { name: 'Workspace, Choose a workspace and its sessions' }));
    expect(view.getByRole('button', { name: /My workspace/ })).toBeTruthy();
    expect(view.queryByText('Their workspace')).toBeNull();
  });

  it('combines two unlinked computers without inventing an account and watches both for changes', async () => {
    const { props } = twoUnlinked();
    const view = render(<CalendarFederationPage {...slotPropsFixture().props} {...props} />);
    await view.findByText('A work');
    expect(view.getByText('B work')).toBeTruthy();
    expect(transport.revisionHosts).toEqual(['pair-a', 'pair-b']);
  });

  it('uses the same Options flow for one unlinked computer without redundant computer controls', async () => {
    const { a, props } = twoUnlinked();
    const view = render(
      <CalendarFederationPage
        {...slotPropsFixture().props}
        {...props}
        host={{ hostId: 'pair-a', connectedHosts: [props.host!.connectedHosts[0]!] }}
        availableWorkspaces={[{ id: 'pair-a/w', name: 'Notes', federationHostId: 'pair-a', workspaceId: 'w' }]}
      />,
    );
    await view.findByText('A work');
    expect(view.queryByText('MacBook Pro')).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Calendar options' }));
    expect(view.queryByRole('button', { name: /Computers,/ })).toBeNull();
    expect(view.queryByRole('button', { name: /Create on,/ })).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Scope, All' }));
    fireEvent.click(view.getByRole('button', { name: 'Workspace, Choose a workspace and its sessions' }));
    fireEvent.click(view.getByRole('button', { name: 'Notes, MacBook Pro' }));
    await waitFor(() => expect(a.client.workspace).toHaveBeenCalledWith('w'));
    expect(view.getByRole('button', { name: 'Workspace, Notes' })).toBeTruthy();
  });

  it('keeps the preferred creation computer when the viewing filter changes and saves there', async () => {
    const { a, b, props } = twoUnlinked();
    b.host.targets.mockResolvedValue({
      ok: true,
      data: {
        owner: { level: 'global' },
        workspaces: [{ id: 'wb', name: 'B notes', path: '/notes', active: true }],
        sessions: [],
      },
    } as never);
    b.host.create.mockResolvedValue({ ok: true, data: unlinkedEvent('New') } as never);
    const view = render(<CalendarFederationPage {...slotPropsFixture().props} {...props} />);
    await view.findByText('A work');
    fireEvent.click(view.getByRole('button', { name: 'Calendar options' }));
    fireEvent.click(view.getByRole('button', { name: 'Create on, MacBook Pro' }));
    fireEvent.click(view.getByRole('button', { name: 'Studio Mac, Connected' }));
    fireEvent.click(view.getByRole('button', { name: 'Computers, All computers' }));
    fireEvent.click(view.getByRole('button', { name: 'MacBook Pro, Connected' }));
    await waitFor(() => expect(view.queryByText('B work')).toBeNull());
    expect(view.queryByRole('button', { name: /Create on,/ })).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Computers, MacBook Pro' }));
    fireEvent.click(view.getByRole('button', { name: 'All computers, Combine events in one calendar' }));
    await view.findByText('B work');
    expect(view.getByRole('button', { name: 'Create on, Studio Mac' })).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'New event' }));
    fireEvent.change(await view.findByLabelText('Title'), { target: { value: 'New' } });
    fireEvent.change(view.getByLabelText('What should Po do?'), { target: { value: 'Work' } });
    fireEvent.click(view.getByRole('button', { name: 'Interval' }));
    fireEvent.click(view.getByRole('button', { name: 'B notes' }));
    fireEvent.click(view.getByRole('button', { name: 'Schedule event' }));
    await waitFor(() => expect(b.host.create).toHaveBeenCalledOnce());
    expect(a.host.create).not.toHaveBeenCalled();
  });

  it('routes scoped creation to its owner even when another creation computer is preferred', async () => {
    const { a, b, props } = twoUnlinked();
    function Harness() {
      const calendar = usePersonalCalendar(props, calendarAudience(props), {
        scope: 'Workspace',
        createHost: 'pair-b',
        choice: { id: 'pair-a/w', name: 'A notes', federationHostId: 'pair-a', workspaceId: 'w' },
      });
      return (
        <button onClick={() => void calendar.api!.host.create({ body: { title: 'Scoped' } } as never)}>
          Create scoped event
        </button>
      );
    }
    const view = render(<Harness />);
    fireEvent.click(view.getByRole('button', { name: 'Create scoped event' }));
    await waitFor(() => expect(a.client.workspace).toHaveBeenCalledWith('w'));
    expect(a.scoped.create).toHaveBeenCalledOnce();
    expect(b.host.create).not.toHaveBeenCalled();
  });

  it('opens the new-event editor on a combined calendar', async () => {
    const { props } = twoUnlinked();
    const view = render(<CalendarFederationPage {...slotPropsFixture().props} {...props} />);
    await view.findByText('A work');
    fireEvent.click(view.getByRole('button', { name: 'Calendar options' }));
    fireEvent.click(view.getByRole('button', { name: 'New event' }));
    const title = await view.findByLabelText('Title');
    expect(title.closest('[data-native-scroll]')).toBeNull();
    expect(title.closest('[data-sheet-scroll="true"]')).not.toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'Cancel' }));
    expect(view.queryByLabelText('Title')).toBeNull();
  });

  it('offers a new event only the workspaces of the computer it will be saved on', async () => {
    const { a, b, props } = twoUnlinked();
    const targets = (workspaces: { id: string; name: string }[]) => ({
      ok: true,
      data: {
        owner: { level: 'global' },
        workspaces: workspaces.map((workspace) => ({ ...workspace, path: `/${workspace.name}`, active: true })),
        sessions: [],
      },
    });
    // The same repository can be open on both computers under one id.
    a.host.targets.mockResolvedValue(
      targets([
        { id: 'wa', name: 'A notes' },
        { id: 'shared', name: 'Shared' },
      ]) as never,
    );
    b.host.targets.mockResolvedValue(
      targets([
        { id: 'wb', name: 'B notes' },
        { id: 'shared', name: 'Shared' },
      ]) as never,
    );
    const view = render(<CalendarFederationPage {...slotPropsFixture().props} {...props} />);
    await view.findByText('A work');
    fireEvent.click(view.getByRole('button', { name: 'Calendar options' }));
    fireEvent.click(view.getByRole('button', { name: 'New event' }));
    await view.findByLabelText('Title');
    // New events go to the first online computer until the person picks another.
    expect(view.getByRole('button', { name: 'A notes' })).toBeTruthy();
    expect(view.getAllByRole('button', { name: 'Shared' })).toHaveLength(1);
    expect(view.queryByRole('button', { name: 'B notes' })).toBeNull();
  });
  it('shows both computers on the Home card, each tagged with its computer', async () => {
    const { CalendarHomeCard } =
      await import('../../src/extensions/(frontend)/fill/_components/CalendarHomeCard.native');
    const { props } = twoUnlinked();
    const view = render(<CalendarHomeCard {...slotPropsFixture().props} {...props} />);
    await view.findByText(/A work/);
    expect(view.getByText(/B work/)).toBeTruthy();
    expect(view.getByText(/B work.*Studio Mac/)).toBeTruthy();
    expect(view.getByText(/A work.*MacBook Pro/)).toBeTruthy();
  });

  it('keeps a workspace tile on its owning host instead of joining the personal calendars', async () => {
    const { CalendarHomeCard } =
      await import('../../src/extensions/(frontend)/fill/_components/CalendarHomeCard.native');
    const { a, b, props } = twoUnlinked();
    const selected = fixture();
    const view = render(<CalendarHomeCard {...slotPropsFixture().props} {...props} workspaceId="pair-a/w" bodyOnly />);
    await view.findByText(/Review work/);
    expect(selected.client.workspace).toHaveBeenCalledWith('pair-a/w');
    expect(a.host.list).not.toHaveBeenCalled();
    expect(b.host.list).not.toHaveBeenCalled();
    expect(selected.host.list).not.toHaveBeenCalled();
    expect(view.queryByRole('button', { name: 'Calendar' })).toBeNull();
    expect(view.queryByText(/A work/)).toBeNull();
    expect(view.queryByText(/B work/)).toBeNull();
  });

  it('still shows B when A is offline', async () => {
    const { a, props } = twoUnlinked(false);
    const view = render(<CalendarFederationPage {...slotPropsFixture().props} {...props} />);
    await view.findByText('B work');
    expect(view.queryByText('A work')).toBeNull();
    expect(a.host.list).not.toHaveBeenCalled();
  });

  it('creates on the chosen computer and runs an event only on its own computer, same ids kept apart', async () => {
    const { a, b, props } = twoUnlinked();
    let calendar: ReturnType<typeof usePersonalCalendar> | undefined;
    function Harness({ capture }: { capture: (value: ReturnType<typeof usePersonalCalendar>) => void }) {
      capture(usePersonalCalendar(props, calendarAudience(props), { createHost: 'pair-b' }));
      return null;
    }
    render(
      <Harness
        capture={(value) => {
          calendar = value;
        }}
      />,
    );
    const api = calendar!.api!.host;
    const listed = await act(() => api.list());
    expect(listed.ok && listed.data.events.map((row) => row.id)).toEqual(['pair-a/event', 'pair-b/event']);
    await api.create({ body: { title: 'New' } } as never);
    expect(b.host.create).toHaveBeenCalledOnce();
    expect(a.host.create).not.toHaveBeenCalled();
    await api.runNow({ params: { id: 'pair-a/event' } });
    expect(a.host.runNow).toHaveBeenCalledWith(expect.objectContaining({ params: { id: 'event' } }));
    expect(b.host.runNow).not.toHaveBeenCalled();
  });

  it('runs an event from its detail page without cancelling it, then shows its runs again', async () => {
    const { a, b, props } = twoUnlinked();
    a.host.runNow.mockResolvedValue({ ok: true, data: unlinkedEvent('A work') });
    const view = render(
      <CalendarFederationPage {...slotPropsFixture().props} {...props} detailEventId="pair-a/event" />,
    );
    await view.findByText('More actions');
    await waitFor(() =>
      expect(view.getByRole('button', { name: 'More actions' }).hasAttribute('disabled')).toBe(false),
    );
    fireEvent.click(view.getByRole('button', { name: 'More actions' }));
    fireEvent.click(view.getByRole('button', { name: 'Run now' }));
    await waitFor(() => expect(a.host.runNow).toHaveBeenCalledOnce());
    expect(a.host.cancel).not.toHaveBeenCalled();
    expect(b.host.runNow).not.toHaveBeenCalled();
    // The run reloads the calendar; the detail page reads the event's history again instead of waiting forever.
    await waitFor(() => expect(a.host.history).toHaveBeenCalledTimes(2));
    expect(await view.findByText('No runs yet.')).toBeTruthy();
  });
});

it('keeps one sheet owner while drilling in, going back and choosing a connected creation computer', () => {
  const onScope = vi.fn();
  const onCreateHost = vi.fn();
  const view = render(
    <CalendarOptions
      scope="Everything"
      workspace="Work"
      session="Review"
      timezone="UTC"
      hosts={[
        { id: 'a', label: 'A', connected: true },
        { id: 'b', label: 'B', connected: true },
        { id: 'c', label: 'C', connected: false },
      ]}
      createHost="c"
      onScope={onScope}
      onHost={vi.fn()}
      onCreateHost={onCreateHost}
    />,
  );
  expect(view.queryByText('Scope')).toBeNull();
  fireEvent.click(view.getByRole('button', { name: 'Calendar options' }));
  const owner = view.container.querySelector('[data-sheet-owner]');
  fireEvent.click(view.getByRole('button', { name: 'Scope, All' }));
  expect(view.container.querySelectorAll('[data-sheet-owner]')).toHaveLength(1);
  expect(view.container.querySelector('[data-sheet-owner]')).toBe(owner);
  fireEvent.click(view.getByRole('button', { name: 'Back to calendar options' }));
  fireEvent.click(view.getByRole('button', { name: 'Create on, A' }));
  expect(view.queryByRole('button', { name: /All computers,/ })).toBeNull();
  const offline = view.getByRole('button', { name: 'C, Offline, reconnect to create events' }) as HTMLButtonElement;
  expect(offline.disabled).toBe(true);
  expect(offline.getAttribute('aria-selected')).toBe('false');
  expect(view.getByRole('button', { name: 'A, Connected' }).getAttribute('aria-selected')).toBe('true');
  fireEvent.click(offline);
  expect(onCreateHost).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole('button', { name: 'B, Connected' }));
  expect(onCreateHost).toHaveBeenCalledWith('b');
  expect(onScope).not.toHaveBeenCalled();
  expect(view.container.querySelector('[data-sheet-owner]')).toBe(owner);
  fireEvent.click(view.getByRole('button', { name: 'Done' }));
  expect(view.container.querySelector('[data-sheet-owner]')).toBeNull();
});

it('updates native calendar empty states and actions with the selected language', () => {
  registerLocaleCatalog('zh-CN', {
    'calendar.ui.nothingScheduled': '暂无日程',
    'calendar.ui.newEvent': '新建日程',
    'calendar.ui.options': '选项',
  });
  const actions = panelActions();
  try {
    const view = render(<CalendarTarget fixture={panelData} state="empty" actions={actions} />);
    expect(view.getByText('Nothing scheduled')).toBeTruthy();
    act(() => setLocale('zh-CN'));
    expect(view.getByText('暂无日程')).toBeTruthy();
    view.rerender(<CalendarTarget fixture={panelData} actions={actions} />);
    fireEvent.click(view.getByRole('button', { name: '新建日程' }));
    expect(actions.create).toHaveBeenCalledTimes(1);
    act(() => setLocale('en'));
    view.rerender(<CalendarTarget fixture={panelData} state="empty" actions={actions} />);
    expect(view.getByText('Nothing scheduled')).toBeTruthy();
  } finally {
    cleanup();
    resetLocaleForTests();
  }
});
