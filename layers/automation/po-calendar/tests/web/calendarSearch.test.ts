import { formatMessage } from '@agimon-ai/po-core/locale';
import { describe, expect, it } from 'vitest';

import { calendarGrid, calendarShift } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/calendarDates';
import {
  CALENDAR_FILTERS,
  calendarDayGroups as localizedDayGroups,
  calendarGridGroups,
  calendarListFilters,
  calendarOwnerTag as localizedOwnerTag,
  calendarWorkspaceOptions,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/calendarSearch';
import { helpGuides } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_lib/helpGuides';
import type { CalendarEvent } from '../../src/types/calendar';
import type { CalendarTargetsView } from '../../src/types/calendarApi';

const now = new Date(2026, 9, 22, 8).getTime();
const hour = 3_600_000;
const event = (id: string, patch: Partial<CalendarEvent>): CalendarEvent => ({
  id,
  revision: 1,
  homeHostId: 'host-a',
  title: id,
  prompt: `Prompt for ${id}`,
  owner: { level: 'global' },
  schedule: { kind: 'once', at: now + hour, tz: 'UTC' },
  target: { kind: 'newSession', workspaceId: 'ws-a', cwd: '/a' },
  status: 'active',
  nextDueAt: now + hour,
  createdAt: now,
  updatedAt: now,
  ...patch,
});
const targets: CalendarTargetsView = {
  owner: { level: 'global' },
  workspaces: [
    { id: 'ws-a', name: 'atlas', path: '/a', active: true },
    { id: 'ws-b', name: 'po-studio', path: '/b', active: true },
  ],
  sessions: [{ sessionId: 's1', workspaceId: 'ws-b', name: 'Bugs', asleep: false }],
};
const events = [
  event('triage', {}),
  event('review', {
    owner: { level: 'session', workspaceId: 'ws-b', sessionId: 's1' },
    schedule: { kind: 'cron', expr: '0 11 * * 1-5', tz: 'UTC' },
    target: { kind: 'existingSession', sessionId: 's1' },
    nextDueAt: now + 3 * hour,
  }),
  event('deps', { status: 'paused', target: { kind: 'existingSession', sessionId: 's1' }, nextDueAt: now + 26 * hour }),
  event('old', { status: 'done', nextDueAt: null, updatedAt: now + 50 * hour }),
];

const english = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(fallback, vars);
const calendarOwnerTag = (
  event: Parameters<typeof localizedOwnerTag>[0],
  targets?: Parameters<typeof localizedOwnerTag>[2],
) => localizedOwnerTag(event, english, targets);
const calendarDayGroups = <T extends Parameters<typeof localizedDayGroups>[0][number]>(
  events: readonly T[],
  now: number,
) => localizedDayGroups(events, now, 'en', english);

describe('Calendar page search', () => {
  it('sends only the filters that narrow the list', () => {
    expect(calendarListFilters(CALENDAR_FILTERS)).toEqual({ status: 'open' });
    expect(calendarListFilters({ query: '  atlas ', workspace: 'ws-b', status: 'all', kind: 'cron' })).toEqual({
      q: 'atlas',
      workspace: 'ws-b',
      kind: 'cron',
    });
  });

  it('offers every workspace by name and tags owners by name', () => {
    expect(calendarWorkspaceOptions({ ...targets, workspaces: [...targets.workspaces].reverse() })).toEqual([
      { id: 'ws-a', name: 'atlas' },
      { id: 'ws-b', name: 'po-studio' },
    ]);
    expect(events.map((e) => calendarOwnerTag(e, targets))).toEqual([
      'All workspaces',
      'Session · po-studio',
      'All workspaces',
      'All workspaces',
    ]);
  });

  it('groups ordered events into Today, Tomorrow and later days', () => {
    const groups = calendarDayGroups(events, now);
    expect(groups.map((group) => [group.label, group.events.map((e) => e.id)])).toEqual([
      ['Today', ['triage', 'review']],
      ['Tomorrow', ['deps']],
      [new Date(now + 50 * hour).toLocaleDateString('en', { weekday: 'long', day: 'numeric', month: 'long' }), ['old']],
    ]);
  });

  it('lays out Monday-first month and week grids and moves between them', () => {
    const month = calendarGrid('month', now);
    expect(month.days).toHaveLength(35);
    expect(new Date(month.from)).toEqual(new Date(2026, 8, 28));
    expect(new Date(month.to)).toEqual(new Date(2026, 10, 2));
    const week = calendarGrid('week', now);
    expect(week.days.map((day) => new Date(day).getDate())).toEqual([19, 20, 21, 22, 23, 24, 25]);
    expect(new Date(calendarShift('month', now, 1, 0))).toEqual(new Date(2026, 10, 1, 8));
    expect(new Date(calendarShift('week', now, -1, 0))).toEqual(new Date(2026, 9, 15, 8));
    expect(calendarShift('week', now, 0, 42)).toBe(42);
  });

  it('puts each run on its grid day in time order', () => {
    const { days, to } = calendarGrid('week', now);
    const runs = [
      { ...events[1]!, occurrences: [now + 3 * hour, now + 27 * hour] },
      { ...events[0]!, projectedDueAt: now + hour },
      { ...events[2]!, occurrences: [to + hour] },
    ];
    const groups = calendarGridGroups(runs, days, to);
    expect(groups[3]!.map((e) => [e.id, e.projectedDueAt])).toEqual([
      ['triage', now + hour],
      ['review', now + 3 * hour],
    ]);
    expect(groups[4]!.map((e) => e.id)).toEqual(['review']);
    expect(groups.flat()).toHaveLength(3);
  });
});

it('declares help translation keys and uses the person locale for search day headings', () => {
  const labels: Record<string, string> = { 'calendar.ui.today': '今天', 'calendar.ui.tomorrow': '明天' };
  const t = (key: string, fallback: string) => labels[key] ?? fallback;
  expect(helpGuides).toMatchObject({
    label: 'Calendar',
    labelKey: 'calendar.ui.calendar',
    guides: [
      { question: 'How do I schedule a prompt?', questionKey: 'calendar.help.scheduleQuestion' },
      { questionKey: 'calendar.help.repeatQuestion' },
    ],
  });
  expect(localizedDayGroups(events, now, 'zh-CN', t).map((group) => group.label)).toEqual([
    '今天',
    '明天',
    new Date(now + 50 * hour).toLocaleDateString('zh-CN', { weekday: 'long', day: 'numeric', month: 'long' }),
  ]);
});
