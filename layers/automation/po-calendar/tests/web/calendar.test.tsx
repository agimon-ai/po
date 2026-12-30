import { formatMessage } from '@agimon-ai/po-core/locale';
import { registerLocaleCatalog, setLocale } from '@agimon-ai/po-core/web';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { CALENDAR_DESIGN } from '../../src/constants/calendarDesign';
import { calendarInstant as localizedCalendarInstant } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/calendarDates';
import {
  type CalendarFields,
  timeZones,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/calendarEditor';
import { calendarStopReason } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/calendarView';
import {
  calendarEventView,
  calendarInput as localizedCalendarInput,
  calendarOwnerClient,
  qualifyCalendarId,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/useCalendar';
import { CalendarTarget } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/CalendarPanelView';
import { EventSheetTarget } from '../../src/extensions/workspaces/sessions/(frontend)/dock/_components/EventSheetView';

const english = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(fallback, vars);
const calendarInstant = (date: string, time: string, zone: string) =>
  localizedCalendarInstant(date, time, zone, english);
const calendarInput = (
  fields: Parameters<typeof localizedCalendarInput>[0],
  targets: Parameters<typeof localizedCalendarInput>[1],
  existing?: Parameters<typeof localizedCalendarInput>[3],
) => localizedCalendarInput(fields, targets, english, existing);

describe('Calendar frontend', () => {
  it('lists runtime time zones and keeps an unlisted current zone first', () => {
    const zones = timeZones('Europe/Paris');
    expect(zones[0]).toBe('UTC');
    expect(zones.filter((zone) => zone === 'UTC')).toHaveLength(1);
    expect(zones).toContain('Europe/Paris');
    expect(timeZones('Etc/Unlisted')[0]).toBe('Etc/Unlisted');
  });
  it('shows readable schedules on cards and details, never the raw cron expression', () => {
    const base = {
      id: 'e',
      homeHostId: 'h',
      title: 'Daily',
      prompt: 'Go',
      owner: { level: 'global' as const },
      target: { kind: 'existingSession' as const, sessionId: 's' },
      status: 'active' as const,
      revision: 1,
      createdAt: 0,
      updatedAt: 0,
      nextDueAt: 0,
    };
    const cron = { kind: 'cron' as const, expr: '0 9 * * *', tz: 'UTC' };
    expect(
      calendarEventView({ ...base, schedule: cron, cronLabel: 'Daily at 9:00 am UTC time' }, 'en', english).schedule,
    ).toBe('Daily at 9:00 am UTC time');
    expect(calendarEventView({ ...base, schedule: cron }, 'en', english).schedule).toBe('Custom recurrence');
    expect(calendarEventView({ ...base, schedule: { kind: 'interval', seconds: 300 } }, 'en', english).schedule).toBe(
      'Every 5 minutes',
    );
  });
  it('explains only the auto-pause codes Po knows how to recover from', () => {
    expect(calendarStopReason('target-missing', english)).toContain('no longer exists');
    expect(calendarStopReason('grant-expired', english)).toContain('approve it again');
    expect(calendarStopReason('event-changed', english)).toBe('The event changed before this run started.');
    expect(calendarStopReason('manual', english)).toBeUndefined();
    expect(calendarStopReason(undefined, english)).toBeUndefined();
  });
  it('translates calendar captions without translating session names or supplied ranges', () => {
    const unregister = registerLocaleCatalog('zh-CN', {
      'calendar.ui.sessionCaption': '当前会话 · {session}',
      'calendar.ui.exampleWeekRange': '2026年10月19日至25日',
      'calendar.ui.exampleToday': '今天 · 10月22日，星期四',
    });
    setLocale('zh-CN');
    try {
      const html = renderToStaticMarkup(<CalendarTarget fixture={CALENDAR_DESIGN} />);
      expect(html).toContain('当前会话 · Release planning');
      expect(html).toContain('2026年10月19日至25日');
      expect(html).toContain('今天 · 10月22日，星期四');
      const supplied = renderToStaticMarkup(
        <CalendarTarget fixture={{ ...CALENDAR_DESIGN, range: 'My custom range' }} />,
      );
      expect(supplied).toContain('My custom range');
    } finally {
      setLocale('en');
      unregister();
    }
  });
  it('resolves wall time in an IANA timezone and rejects DST gaps', () => {
    expect(calendarInstant('2026-10-22', '14:30', 'Asia/Ho_Chi_Minh')).toBe(Date.parse('2026-10-22T07:30Z'));
    expect(() => calendarInstant('2026-03-08', '02:30', 'America/New_York')).toThrow('does not exist');
  });
  it('qualifies owning route identities without double-prefixing', () => {
    expect(qualifyCalendarId('session', 'host/current')).toBe('host/session');
    expect(qualifyCalendarId('host/session', 'host/current')).toBe('host/session');
    // The Calendar page hands Po Cloud's dialogs the host prefix alone.
    expect(qualifyCalendarId('session', 'host/')).toBe('host/session');
    const calls: string[] = [];
    const client = {
      host: {},
      workspace: (id: string) => {
        calls.push(id);
        return {};
      },
      session: (id: string) => {
        calls.push(id);
        return {};
      },
    };
    calendarOwnerClient(
      client as Parameters<typeof calendarOwnerClient>[0],
      { level: 'session', workspaceId: 'w', sessionId: 's' },
      'h/current',
    );
    calendarOwnerClient(
      client as Parameters<typeof calendarOwnerClient>[0],
      { level: 'workspace', workspaceId: 'w' },
      'h/current',
    );
    expect(calls).toEqual(['h/s', 'h/w']);
  });
  it('omits owner from create and uses chosen target paths', () => {
    const fields = {
      title: 'Title',
      prompt: 'Prompt',
      kind: 'Interval',
      seconds: '300',
      targetKind: 'New session',
      targetId: 'w',
    } as CalendarFields;
    const input = calendarInput(fields, {
      owner: { level: 'global' },
      sessions: [],
      workspaces: [{ id: 'w', name: 'Work', path: '/work', active: true }],
    });
    expect(input).toEqual({
      title: 'Title',
      prompt: 'Prompt',
      schedule: { kind: 'interval', seconds: 300 },
      target: { kind: 'newSession', workspaceId: 'w', cwd: '/work' },
    });
    expect(() =>
      calendarInput({ ...fields, seconds: '0' }, { owner: { level: 'global' }, sessions: [], workspaces: [] }),
    ).toThrow('interval');
  });
  it('saves the random delay in seconds and validates it against the cadence', () => {
    const fields = {
      title: 'Title',
      prompt: 'Prompt',
      kind: 'Interval',
      seconds: '300',
      delay: '45',
      targetKind: 'New session',
      targetId: 'w',
    } as CalendarFields;
    const targets = {
      owner: { level: 'global' as const },
      sessions: [],
      workspaces: [{ id: 'w', name: 'Work', path: '/work', active: true }],
    };
    expect(calendarInput(fields, targets).schedule).toEqual({
      kind: 'interval',
      seconds: 300,
      randomDelaySeconds: 45,
    });
    expect(calendarInput({ ...fields, delay: '0' }, targets).schedule).toEqual({
      kind: 'interval',
      seconds: 300,
    });
    expect(calendarInput({ ...fields, delay: undefined }, targets).schedule).toEqual({
      kind: 'interval',
      seconds: 300,
    });
    expect(() => calendarInput({ ...fields, delay: '300' }, targets)).toThrow('shorter than the interval');
    for (const delay of ['-1', '3601', '1.5', 'abc', ''])
      expect(() => calendarInput({ ...fields, delay }, targets)).toThrow('0 to 3,600');
    expect(
      calendarInput(
        {
          ...fields,
          kind: 'Cron',
          expr: '0 9 * * *',
          tz: 'UTC',
          delay: '3600',
        },
        targets,
      ).schedule,
    ).toEqual({
      kind: 'cron',
      expr: '0 9 * * *',
      tz: 'UTC',
      randomDelaySeconds: 3600,
    });
  });
  it('keeps the real presentation renderable by original stories and exposes empty recovery', () => {
    expect(renderToStaticMarkup(<CalendarTarget fixture={CALENDAR_DESIGN} />)).toContain('Review pull requests');
    expect(renderToStaticMarkup(<CalendarTarget fixture={CALENDAR_DESIGN} state="error" />)).toContain('Try again');
  });
  it('uses broad API results without re-filtering them as session-only and wires action labels', () => {
    const actions = {
      busy: false,
      scope: () => {},
      day: () => {},
      week: () => {},
      today: () => {},
      create: () => {},
      retry: () => {},
      event: () => {},
    };
    const html = renderToStaticMarkup(<CalendarTarget fixture={CALENDAR_DESIGN} actions={actions} detail />);
    expect(html).toContain('Daily digest');
    // The open event's details portal out of static markup; the workflow tests drive them.
    for (const label of ['New event', 'Previous week', 'Next week']) expect(html).toContain(label);
  });
  it('renders real editor ownership and available target choices', () => {
    const fields = {
      title: 'A real title',
      prompt: 'A real prompt',
      kind: 'Interval',
      seconds: '300',
      targetKind: 'Existing session',
      targetId: 's',
      tz: 'UTC',
      date: '2026-10-22',
      time: '14:30',
      expr: '0 9 * * 1-5',
    };
    const html = renderToStaticMarkup(
      <EventSheetTarget
        fixture={CALENDAR_DESIGN}
        editor={{
          fields,
          owner: 'Workspace',
          busy: false,
          choices: [{ id: 's', name: 'My sleeping session' }],
          set: () => {},
          save: () => {},
          close: () => {},
        }}
      />,
    );
    expect(html).toContain('A real title');
    expect(html).toContain('My sleeping session');
    expect(html).not.toContain('Prepare release notes');
    expect(html).toContain('Schedule event');
  });
  it('keeps Run in tab values as the stable id under a translated label', () => {
    const unregister = registerLocaleCatalog('vi', { 'calendar.label.newsession': 'Phiên mới' });
    setLocale('vi');
    try {
      const html = renderToStaticMarkup(<EventSheetTarget fixture={CALENDAR_DESIGN} />);
      expect(html).toContain('Phiên mới');
      // Radix names each trigger by its value; a translated value would leak into fields.targetKind.
      expect(html).toContain('-trigger-New session');
      expect(html).not.toContain('-trigger-Phiên mới');
    } finally {
      setLocale('en');
      unregister();
    }
  });
  it('says why a denied level is empty and offers the session calendar', () => {
    const html = renderToStaticMarkup(
      <CalendarTarget fixture={CALENDAR_DESIGN} state="denied" initialScope="Workspace" />,
    );
    expect(html).toContain('This calendar is not available');
    expect(html).toContain('Show this session');
    expect(html).not.toContain('design target');
  });
});
