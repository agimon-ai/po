import { formatMessage, translateMessage } from '@agimon-ai/po-core/locale';
import { describe, expect, it } from 'vitest';

import {
  calendarActivity as localizedActivity,
  calendarCardSummary as localizedSummary,
  calendarInterval as localizedInterval,
  calendarDateTime,
  calendarShortDateTime,
  type CalendarCardInput,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/calendarToolView';

const english = (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
  formatMessage(fallback, vars);
const calendarCardSummary = (input: CalendarCardInput) => localizedSummary(input, 'en', english);
const calendarActivity = (input: CalendarCardInput) => localizedActivity(input, 'en', english);
const calendarInterval = (seconds: number) => localizedInterval(seconds, 'en', english);
const chinese = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
  translateMessage(
    {
      'zh-CN': {
        'calendar.interval.hour': '每小时',
        'calendar.interval.hours': '每 {count} 小时',
        'calendar.interval.minute': '每分钟',
        'calendar.interval.minutes': '每 {count} 分钟',
        'calendar.interval.second': '每秒',
        'calendar.interval.seconds': '每 {count} 秒',
        'calendar.count.events.none': '没有事件',
        'calendar.count.events.one': '{count} 个事件',
        'calendar.count.events.many': '{count} 个事件',
        'calendar.count.runs.one': '{count} 次运行',
        'calendar.count.runs.many': '{count} 次运行',
        'calendar.count.recurring.one': '{count} 个重复事件',
        'calendar.count.recurring.many': '{count} 个重复事件',
        'calendar.tool.scheduled': '已安排',
        'calendar.tool.paused': '已暂停',
        'calendar.tool.failed': '失败',
        'calendar.runs.promptHere': '在此会话中发送提示',
        'calendar.runs.workflowNewFolder': '在 {folder} 的新会话中运行工作流 {workflow}',
      },
    },
    'zh-CN',
    key,
    fallback,
    vars,
  );

const event = {
  id: 'e1',
  title: 'Morning review',
  schedule: { kind: 'once', at: Date.UTC(2026, 10, 5, 22, 0), tz: 'Australia/Sydney' },
  target: { kind: 'existingSession', sessionId: 's1' },
  prompt: 'Summarise overnight changes.',
  status: 'active',
  nextDueAt: Date.UTC(2026, 10, 5, 22, 0),
};

const call = (toolName: string, details: unknown, extra: Partial<CalendarCardInput> = {}): CalendarCardInput => ({
  toolName,
  args: {},
  result: { content: [], details },
  output: JSON.stringify(details),
  running: false,
  isError: false,
  sessionId: 's1',
  ...extra,
});

describe('calendarCardSummary', () => {
  it('shows a scheduled one-off in its own zone, not the viewer’s', () => {
    const summary = calendarCardSummary(call('calendar_schedule', event));
    expect(summary).toMatchObject({ tone: 'ok', outcome: 'Scheduled', summary: 'Morning review' });
    expect(summary.event).toMatchObject({ zone: 'Australia/Sydney', runs: 'Prompt in this session' });
    // 22:00 UTC on 5 Nov is 9:00 am on Friday 6 Nov in Sydney (daylight time).
    expect(summary.event?.when).toMatch(/6/);
    expect(summary.event?.when).toMatch(/9:00/);
    expect(summary.event?.prompt).toBe('Summarise overnight changes.');
  });

  it('reads a common cron as words with its next run, keeps a custom one literal, and names a new-session target', () => {
    const cron = {
      ...event,
      schedule: { kind: 'cron', expr: '0 9 * * 1-5', tz: 'Australia/Sydney' },
      target: { kind: 'newSession', cwd: '/Users/me/po-studio' },
    };
    const summary = calendarCardSummary(call('calendar_schedule', cron));
    expect(summary.event).toMatchObject({ when: expect.not.stringContaining('*'), runs: 'New session in po-studio' });
    expect(summary.event?.cron).toBeUndefined();
    const custom = calendarCardSummary(
      call('calendar_schedule', { ...cron, schedule: { kind: 'cron', expr: '7 3 1-7 * 1', tz: 'Australia/Sydney' } }),
    );
    expect(custom.event).toMatchObject({ when: '7 3 1-7 * 1', cron: true });
    expect(summary.event?.next).toMatch(/9:00/);
  });

  it('reads cancel and pause quietly, without the prompt or a next run', () => {
    const cancelled = calendarCardSummary(call('calendar_cancel', { ...event, status: 'cancelled', nextDueAt: null }));
    expect(cancelled).toMatchObject({ tone: 'neutral', outcome: 'Cancelled' });
    expect(cancelled.event?.prompt).toBeUndefined();
    expect(calendarCardSummary(call('calendar_pause', { ...event, status: 'paused' }))).toMatchObject({
      outcome: 'Paused',
    });
  });

  it('lists events with a paused badge, and says so calmly when empty', () => {
    const list = calendarCardSummary(call('calendar_list', [event, { ...event, id: 'e2', status: 'paused' }]));
    expect(list.summary).toBe('2 events');
    expect(list.events?.[1]?.status).toEqual({ label: 'Paused', tone: 'neutral' });
    expect(calendarCardSummary(call('calendar_list', []))).toMatchObject({
      summary: 'No events',
      empty: 'Nothing scheduled in this session yet.',
    });
  });

  it('renders both full events and busy rows from a catalogue page', () => {
    const list = calendarCardSummary(
      call('calendar_list', {
        events: [
          event,
          { view: 'busy', title: 'Planning', schedule: 'Every 30s', owner: { name: 'Planning assistant' } },
        ],
        cursor: 'event:next',
      }),
    );
    expect(list.summary).toBe('2 events');
    expect(list.events?.[1]).toEqual({ title: 'Planning', when: 'Every 30s', runs: 'Planning assistant' });
  });
  it('maps run history states to their badges', () => {
    const history = calendarCardSummary(
      call('calendar_history', {
        occurrences: [
          { dueAt: event.nextDueAt, state: 'failed', error: 'Could not reach GitHub.' },
          { dueAt: event.nextDueAt, state: 'blocked' },
        ],
      }),
    );
    expect(history.summary).toBe('2 runs');
    expect(history.runs?.map((run) => [run.label, run.tone, run.note])).toEqual([
      ['Failed', 'error', 'Could not reach GitHub.'],
      ['Needs a session', 'accent', undefined],
    ]);
  });

  it('says what failed in plain words and keeps the reason', () => {
    const failed = calendarCardSummary(
      call('calendar_schedule', undefined, {
        args: { title: 'Morning review' },
        result: null,
        output: 'The timezone is not known yet.',
        isError: true,
      }),
    );
    expect(failed).toMatchObject({
      tone: 'error',
      summary: 'Morning review',
      failure: { heading: 'Not scheduled', detail: 'The timezone is not known yet.' },
      note: 'Nothing was saved.',
    });
  });

  it('shows the draft title while running, and falls back to the raw result for an unknown shape', () => {
    expect(
      calendarCardSummary(call('calendar_schedule', null, { args: { title: 'Draft' }, running: true })),
    ).toMatchObject({ tone: 'running', summary: 'Draft' });
    const odd = calendarCardSummary(call('calendar_update', { surprise: true }));
    expect(odd.event).toBeUndefined();
    expect(odd.details).toContain('surprise');
  });
});

describe('calendarInterval', () => {
  it('uses the largest whole unit', () => {
    expect(calendarInterval(900)).toBe('Every 15 minutes');
    expect(calendarInterval(3600)).toBe('Every hour');
    expect(calendarInterval(45)).toBe('Every 45 seconds');
  });
});

describe('calendarActivity', () => {
  it('names the event, what happened to it, and when', () => {
    const [line] = calendarActivity(call('calendar_schedule', event));
    expect(line).toMatch(/^Scheduled "Morning review" · .*9:00/);
    expect(calendarActivity(call('calendar_cancel', { ...event, status: 'cancelled', nextDueAt: null }))[0]).toMatch(
      /^Cancelled "Morning review"/,
    );
  });

  it('keeps lookups, running calls and failures compact', () => {
    expect(calendarActivity(call('calendar_list', [event]))).toEqual([]);
    expect(calendarActivity(call('calendar_schedule', event, { running: true }))).toEqual([]);
    expect(calendarActivity(call('calendar_schedule', undefined, { isError: true, output: 'no' }))).toEqual([]);
  });
});

describe('selected-locale date and count presentation', () => {
  it.each(['en', 'zh-CN'])('keeps the Sydney timezone while formatting in %s', (locale) => {
    const t = locale === 'en' ? english : chinese;
    const card = localizedSummary(call('calendar_schedule', event), locale, t);
    const expected = new Intl.DateTimeFormat(locale, {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: 'Australia/Sydney',
    }).format(event.nextDueAt);
    expect(card.event?.when).toBe(expected);
    expect(card.event?.zone).toBe('Australia/Sydney');
    expect(card.event?.when).toMatch(/9:00/);
    expect(calendarDateTime(event.nextDueAt, 'Australia/Sydney', locale)).toBe(expected);
    expect(calendarShortDateTime(event.nextDueAt, 'Invalid/Zone', locale)).toBe(
      new Intl.DateTimeFormat(locale, {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        hour: 'numeric',
        minute: '2-digit',
      }).format(event.nextDueAt),
    );
  });
  it('uses whole plural messages, localized counts, and readable cron schedules', () => {
    for (const [seconds, expected] of [
      [1, '每秒'],
      [60, '每分钟'],
      [3600, '每小时'],
      [45, '每 45 秒'],
      [900, '每 15 分钟'],
      [7200, '每 2 小时'],
    ] as const)
      expect(localizedInterval(seconds, 'zh-CN', chinese)).toBe(expected);
    for (const n of [0, 1, 2, 1000]) {
      const card = localizedSummary(
        call(
          'calendar_list',
          Array.from({ length: n }, () => event),
        ),
        'zh-CN',
        chinese,
      );
      expect(card.summary).toBe(n ? `${new Intl.NumberFormat('zh-CN').format(n)} 个事件` : '没有事件');
    }
    const cron = { ...event, schedule: { kind: 'cron', expr: '0 9 * * *', tz: 'Australia/Sydney' } };
    const card = localizedSummary(call('calendar_schedule', cron), 'zh-CN', chinese);
    expect(card.event?.when).not.toContain('*');
    expect(card.event?.cron).toBeUndefined();
    expect(card.event?.next).toBe(calendarShortDateTime(event.nextDueAt, 'Australia/Sydney', 'zh-CN'));
    const history = localizedSummary(
      call('calendar_history', { occurrences: [{ dueAt: event.nextDueAt, state: 'succeeded' }] }),
      'zh-CN',
      chinese,
    );
    expect(history.summary).toBe('1 次运行');
  });
});

it('localizes tool presentation while preserving event identity, prompts and raw details', () => {
  const input = call('calendar_schedule', event);
  const translated = localizedSummary(input, 'zh-CN', chinese);
  expect(translated.outcome).toBe('已安排');
  expect(translated.summary).toBe(event.title);
  expect(translated.event?.runs).toBe('在此会话中发送提示');
  expect(translated.event?.prompt).toBe(event.prompt);
  expect(JSON.parse(translated.details)).toEqual(event);
  const list = localizedSummary(call('calendar_list', [{ ...event, status: 'paused' }]), 'zh-CN', chinese);
  expect(list.events?.[0]?.status).toEqual({ label: '已暂停', tone: 'neutral' });
});
