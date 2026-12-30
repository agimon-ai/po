import { Check } from 'typebox/value';
import { expect, it } from 'vitest';

import { DEFAULT_CALENDAR_PENDING_EXPIRY_MS } from '../../../src/constants/calendar';
import {
  CalendarOccurrenceJobSchema,
  CalendarWorkerRequestSchema,
  parseCalendarEventInput,
} from '../../../src/schemas/calendar';
import { parseCalendarDraft } from '../../../src/schemas/calendarApi';

const event = {
  title: 'Job',
  prompt: 'Run',
  owner: { level: 'global' as const },
  target: { kind: 'newSession' as const, workspaceId: 'workspace', cwd: '/local' },
  schedule: { kind: 'once' as const, at: 1000, tz: 'UTC' },
};
const centralJob = {
  origin: { hostId: 'creator', owner: { level: 'workspace' as const, workspaceId: 'workspace' } },
  lane: { securityScope: 'member', setupDigest: 'sha256:setup', targetHostId: 'worker' },
  portable: true,
};
it('keeps legacy input unchanged and preserves explicit central policy in drafts', () => {
  expect(parseCalendarEventInput(event)).toEqual(event);
  const { owner: _owner, ...draft } = event;
  const input = { ...draft, assignment: { profile: 'agent' }, centralJob };
  expect(parseCalendarDraft(input)).toEqual(input);
  expect(DEFAULT_CALENDAR_PENDING_EXPIRY_MS).toBe(3600000);
  expect(() => parseCalendarDraft({ ...draft, centralJob })).toThrow('explicit profile');
  expect(() => parseCalendarEventInput({ ...event, centralJob: { ...centralJob, pendingExpiryMs: 0 } })).toThrow();
});
it('validates FIFO metadata and rejects credentials in public queue history', () => {
  const metadata = {
    sequence: 1,
    enqueuedAt: 1000,
    expiresAt: 3601000,
    idempotencyKey: 'event:1:1000',
    lane: centralJob.lane,
    snapshot: { event, digest: 'sha256:snapshot' },
    phase: 'pending',
  };
  expect(Check(CalendarOccurrenceJobSchema, metadata)).toBe(true);
  for (const extra of [{ token: 'secret' }, { generation: 1 }, { sequence: 0 }, { sequence: 1.5 }])
    expect(Check(CalendarOccurrenceJobSchema, { ...metadata, ...extra })).toBe(false);
});
it('accepts narrow worker operations but never caller-supplied verified context', () => {
  const request = {
    operation: 'start',
    input: { requestId: 'request', occurrenceId: 'job', generation: 1, token: 'secret' },
  };
  expect(Check(CalendarWorkerRequestSchema, request)).toBe(true);
  expect(Check(CalendarWorkerRequestSchema, { ...request, context: { hostId: 'forged' } })).toBe(false);
  expect(Check(CalendarWorkerRequestSchema, { ...request, input: { ...request.input, hostId: 'forged' } })).toBe(false);
  expect(Check(CalendarWorkerRequestSchema, { ...request, input: { ...request.input, generation: 0 } })).toBe(false);
  expect(
    Check(CalendarWorkerRequestSchema, {
      operation: 'receive',
      input: { requestId: 'r', lane: { securityScope: 'member', setupDigest: 'digest' } },
    }),
  ).toBe(true);
});
