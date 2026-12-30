// po-assistant-terminology: ignore - po-core export owned by Step 3.1
import { DEFAULT_ASSISTANT_WAKE_PERIOD_MS } from '@agimon-ai/po-core/hubChannel';
import { expect, it, vi } from 'vitest';

import { CALENDAR_ASSISTANT_FALLBACK_SOURCE, CALENDAR_ASSISTANT_ROUTINE_SOURCE } from '../../../src/constants/calendar';
import { createCalendarWakeProvider, readOwnedSchedule } from '../../../src/services/calendarWake';
import type { CalendarOwnedSchedule } from '../../../src/services/calendarWake/type';
import type { CalendarEvent } from '../../../src/types/calendar';

const NOW = Date.UTC(2026, 0, 1, 12);
const HOUR = 3_600_000;
const owner = { workspaceId: 'workspace', sessionId: 'session' };
const sessionOwner = { level: 'session' as const, ...owner };

const event = (patch: Partial<CalendarEvent> = {}): CalendarEvent =>
  ({
    id: 'event',
    title: 'Check social',
    owner: sessionOwner,
    status: 'active',
    schedule: { kind: 'interval', seconds: 3600 },
    nextDueAt: NOW + 2 * HOUR,
    ...patch,
  }) as CalendarEvent;

function fixture(events: CalendarEvent[] | 'unavailable', busy: boolean | Error = false) {
  const schedule: CalendarOwnedSchedule =
    events === 'unavailable'
      ? { status: 'unavailable', reason: 'central down' }
      : {
          status: 'ok',
          events,
          busy: vi.fn(async () => {
            if (busy instanceof Error) throw busy;
            return busy;
          }),
        };
  const provider = createCalendarWakeProvider({ owner, ownedSchedule: async () => schedule });
  return { provider, schedule };
}

it('reports this session’s active events, covering one due at the default horizon edge but not five hours away', async () => {
  const { provider } = fixture([
    event({ id: 'edge', nextDueAt: NOW + HOUR }),
    event({ id: 'late', title: 'x'.repeat(200), nextDueAt: NOW + 5 * HOUR }),
    event({ id: 'paused', status: 'paused', nextDueAt: NOW }),
    event({ id: 'peer', owner: { ...sessionOwner, sessionId: 'peer' } }),
  ]);
  // po-assistant-terminology: ignore - po-core export owned by Step 3.1
  const records = await provider.records(NOW, DEFAULT_ASSISTANT_WAKE_PERIOD_MS);
  expect(records.map((entry) => entry.covers)).toEqual([true, false]);
  expect(records[1]!.line).not.toContain('x'.repeat(81));
  expect(records[0]!.line).toMatch(/^- Check social \(every 3600s; next /u);
});

it('counts a queued or running occurrence only when nothing is due, and never reads failures as empty', async () => {
  const running = fixture([event({ nextDueAt: null })], true);
  expect((await running.provider.records(NOW, HOUR)).map((entry) => entry.covers)).toEqual([true]);
  const due = fixture([event({ nextDueAt: NOW })], true);
  await due.provider.records(NOW, HOUR);
  expect(due.schedule.status === 'ok' && due.schedule.busy).not.toHaveBeenCalled();
  await expect(fixture('unavailable').provider.records(NOW, HOUR)).rejects.toThrow('central down');
  await expect(fixture([event({ nextDueAt: null })], new Error('central')).provider.records(NOW, HOUR)).rejects.toThrow(
    'central',
  );
});

it('skips busy reads for a catalogue too large to prove empty', async () => {
  const many = fixture(
    Array.from({ length: 201 }, (_, index) => event({ id: `e${index}`, nextDueAt: null })),
    true,
  );
  expect((await many.provider.records(NOW, HOUR)).every((entry) => !entry.covers)).toBe(true);
});

it('supplies guidance but no timers, and excludes both retired timer sources without reading their busy state', async () => {
  const { provider, schedule } = fixture([
    event({ id: 'fallback', source: CALENDAR_ASSISTANT_FALLBACK_SOURCE }),
    event({ id: 'routine', source: CALENDAR_ASSISTANT_ROUTINE_SOURCE }),
    event({ id: 'ordinary', nextDueAt: NOW }),
    event({
      id: 'other-plugin',
      // po-assistant-terminology: ignore - persisted calendar externalId
      source: { packageName: 'other-plugin', externalId: 'bot-wake-fallback' },
      nextDueAt: NOW,
    }),
  ]);
  expect((await provider.records(NOW, HOUR)).map((entry) => entry.title)).toEqual(['Check social', 'Check social']);
  expect(provider).not.toHaveProperty('schedule');
  expect(provider).not.toHaveProperty('cancel');
  expect(provider.guidance).toContain('Keep work tied to a time on your Calendar schedule.');
  expect(schedule.status === 'ok' && schedule.busy).not.toHaveBeenCalled();
});

it('merges authoritative sources and fails closed when one rejects', async () => {
  const mine = event();
  const ok = await readOwnedSchedule(sessionOwner, [
    { list: async () => [mine], busy: async () => true },
    {
      list: async () => [mine, event({ id: 'peer', owner: { ...sessionOwner, sessionId: 'peer' } })],
      busy: async () => false,
    },
  ]);
  expect(ok.status === 'ok' && ok.events.map((entry) => entry.id)).toEqual(['event']);
  expect(ok.status === 'ok' && (await ok.busy('event'))).toBe(true);
  const down = await readOwnedSchedule(sessionOwner, [
    { list: async () => [mine], busy: async () => false },
    { list: async () => Promise.reject(new Error('central unsupported')), busy: async () => false },
  ]);
  expect(down).toEqual({ status: 'unavailable', reason: 'central unsupported' });
});
