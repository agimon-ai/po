import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import {
  PO_INTELLIGENCE_CONTRACT,
  validateIntelligenceDeltaBatch,
  type IntelligenceAuthorityContext,
  type IntelligenceContributorDefinition,
  type PoIntelligenceService,
} from '@agimon-ai/po-core/intelligence';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { afterEach, expect, it, vi } from 'vitest';

import { CALENDAR_ASSISTANT_FALLBACK_SOURCE, CALENDAR_ASSISTANT_ROUTINE_SOURCE } from '../../../src/constants/calendar';
import { createCalendarSessionState } from '../../../src/services/calendarSession';
import type { CalendarOwnedSchedule } from '../../../src/services/calendarWake/type';
import {
  CALENDAR_AVAILABILITY_GRANT,
  CALENDAR_INTELLIGENCE_CONTRIBUTOR_ID,
  CALENDAR_MAX_BATCH_BYTES,
  CALENDAR_MAX_CURSOR_BYTES,
  CALENDAR_MAX_CURSOR_ENTRIES,
  CALENDAR_MAX_REMOVED_IDS,
  CALENDAR_MAX_RENDERED_CHARS,
  CALENDAR_MAX_SIGNAL_COUNT,
  CALENDAR_MAX_TOMBSTONE_ID_LENGTH,
  createCalendarIntelligenceContributor,
} from '../../../src/services/intelligenceContribution';
import type { CalendarEvent } from '../../../src/types/calendar';
import { scopeFixture } from './calendarScopeTestSupport';

const NOW_MS = Date.UTC(2026, 0, 15, 10, 0, 0);
const NOW_ISO = new Date(NOW_MS).toISOString();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const OWNER = { workspaceId: 'ws-1', sessionId: 'sess-1' };
const SESSION_OWNER = { level: 'session' as const, ...OWNER };

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function authority(patch: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  return {
    principalIssuer: 'https://issuer.example',
    principalSubject: 'person-1',
    identityKind: 'local-owner',
    constituency: 'personal',
    lane: 'private',
    partitionKey: 'pk-private',
    workspaceId: OWNER.workspaceId,
    sessionId: OWNER.sessionId,
    sessionGeneration: 'gen-1',
    trustedAssistant: true,
    grants: [],
    permittedDestinations: ['session:sess-1'],
    authorityFingerprint: 'fp-private-1',
    ...patch,
  };
}

function orgAuthority(patch: Partial<IntelligenceAuthorityContext> = {}): IntelligenceAuthorityContext {
  return authority({
    constituency: 'org-seat',
    lane: 'organizational',
    partitionKey: 'pk-org',
    seatId: 'seat-eng',
    authorityFingerprint: 'fp-org-1',
    ...patch,
  });
}

function makeEvent(patch: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    homeHostId: 'host-1',
    id: 'evt-1',
    revision: 1,
    title: 'Quarterly review',
    owner: SESSION_OWNER,
    status: 'active',
    schedule: { kind: 'once', at: NOW_MS + 45 * MINUTE, tz: 'UTC' },
    target: { kind: 'existingSession', sessionId: OWNER.sessionId },
    nextDueAt: NOW_MS + 45 * MINUTE,
    createdAt: NOW_MS - HOUR,
    updatedAt: NOW_MS - 30 * MINUTE,
    ...patch,
  } as CalendarEvent;
}

function makeSchedule(
  events: readonly CalendarEvent[] | 'unavailable',
  busy: boolean | Error | ((id: string) => boolean | Promise<boolean>) = false,
): CalendarOwnedSchedule {
  if (events === 'unavailable') return { status: 'unavailable', reason: 'central down' };
  return {
    status: 'ok',
    events,
    busy: vi.fn(async (id: string) => {
      if (busy instanceof Error) throw busy;
      if (typeof busy === 'function') return busy(id);
      return busy;
    }),
  };
}

function collectValid(
  contributor: IntelligenceContributorDefinition,
  ctx: {
    authority?: IntelligenceAuthorityContext;
    cursor?: string;
    now?: string;
    signal?: AbortSignal;
  } = {},
) {
  return Promise.resolve(
    contributor.collect({
      authority: ctx.authority ?? authority(),
      cursor: ctx.cursor,
      now: ctx.now ?? NOW_ISO,
      signal: ctx.signal ?? new AbortController().signal,
    }),
  ).then((batch) => {
    const validated = validateIntelligenceDeltaBatch(batch);
    expect(validated.ok, validated.ok ? '' : validated.errors.join('; ')).toBe(true);
    return batch;
  });
}

it('emits approaching commitment signal and preparation opportunity with valid evidenceRefs', async () => {
  const schedule = makeSchedule([makeEvent({ id: 'review', title: 'Design review', nextDueAt: NOW_MS + 45 * MINUTE })]);
  const contributor = createCalendarIntelligenceContributor({
    owner: OWNER,
    ownedSchedule: async () => schedule,
  });

  const batch = await collectValid(contributor);
  const approaching = batch.items.find(
    (item) => item.kind === 'signal' && item.signalType === 'calendar-commitment-approaching',
  );
  const prep = batch.items.find((item) => item.kind === 'opportunity' && item.intent === 'prepare');
  const guidance = batch.items.find((item) => item.kind === 'guidance');

  expect(approaching).toBeDefined();
  expect(approaching && approaching.kind === 'signal' && approaching.summary).toContain('Design review');
  expect(approaching?.audience.scope).toBe('personal');
  expect(prep).toBeDefined();
  expect(prep && prep.kind === 'opportunity' && prep.evidenceRefs).toEqual([approaching!.id]);
  expect(prep && prep.kind === 'opportunity' && prep.summary).toContain('45m');
  expect(guidance).toBeDefined();
  expect(batch.isDelta).toBe(false);
  expect(batch.nextCursor).toBeTypeOf('string');
});

it('suppresses busy active commitments and does not offer preparation while in progress', async () => {
  const schedule = makeSchedule([makeEvent({ id: 'run-now', nextDueAt: NOW_MS + 40 * MINUTE })], true);
  const contributor = createCalendarIntelligenceContributor({
    owner: OWNER,
    ownedSchedule: async () => schedule,
  });

  const batch = await collectValid(contributor);
  const suppression = batch.items.find((item) => item.kind === 'suppression' && item.reason === 'already-in-progress');
  const prep = batch.items.find((item) => item.kind === 'opportunity');
  expect(suppression).toBeDefined();
  expect(prep).toBeUndefined();
});

it('detects schedule conflicts between overlapping approaching commitments', async () => {
  const schedule = makeSchedule([
    makeEvent({ id: 'a', title: 'Sync A', nextDueAt: NOW_MS + 30 * MINUTE }),
    makeEvent({ id: 'b', title: 'Sync B', nextDueAt: NOW_MS + 45 * MINUTE }),
  ]);
  const contributor = createCalendarIntelligenceContributor({
    owner: OWNER,
    ownedSchedule: async () => schedule,
  });

  const batch = await collectValid(contributor);
  const conflict = batch.items.find((item) => item.kind === 'signal' && item.signalType === 'calendar-conflict');
  expect(conflict).toBeDefined();
  expect(conflict && conflict.kind === 'signal' && conflict.summary).toContain('Sync A');
  expect(conflict && conflict.kind === 'signal' && conflict.summary).toContain('Sync B');
  expect(conflict?.references).toHaveLength(2);
});

it('redacts private event IDs, details, reasons, availability, and advice in organizational lanes without host grant', async () => {
  const secretTitle = 'Private medical appointment with Dr Secret';
  const secretPrompt = 'Do not leak this prompt body';
  const secretReason = 'personal emergency';
  const schedule = makeSchedule([
    makeEvent({
      id: 'priv-1',
      title: secretTitle,
      prompt: secretPrompt,
      nextDueAt: NOW_MS + 40 * MINUTE,
      createdBy: { hostId: 'h', sessionId: OWNER.sessionId, personKey: 'person-key-secret' },
    }),
    makeEvent({
      id: 'priv-2',
      title: 'Private conflict event',
      nextDueAt: NOW_MS + 50 * MINUTE,
      centralJob: {
        origin: { hostId: 'h', owner: SESSION_OWNER },
        lane: { securityScope: 's', setupDigest: 'd' },
        visibility: 'shared',
      },
      // peerTitleSafe intentionally omitted: event must remain private
    }),
    makeEvent({
      id: 'priv-paused',
      title: 'Secret paused item',
      status: 'paused',
      pauseReason: secretReason,
      updatedAt: NOW_MS - 10 * MINUTE,
      nextDueAt: null,
    }),
    makeEvent({
      id: 'shared-safe',
      title: 'Team standup',
      nextDueAt: NOW_MS + 120 * MINUTE,
      centralJob: {
        origin: { hostId: 'h', owner: SESSION_OWNER },
        lane: { securityScope: 's', setupDigest: 'd' },
        visibility: 'shared',
      },
      peerTitleSafe: true,
    }),
  ]);
  const contributor = createCalendarIntelligenceContributor({
    owner: OWNER,
    ownedSchedule: async () => schedule,
  });

  // Without host authorization for calendar availability, emit NO availability, NO private IDs, NO conflicts, NO private details
  const unauthorizedBatch = await collectValid(contributor, { authority: orgAuthority({ grants: [] }) });
  const unauthorizedSerialized = JSON.stringify(unauthorizedBatch);

  expect(unauthorizedSerialized).not.toContain('priv-1');
  expect(unauthorizedSerialized).not.toContain('priv-2');
  expect(unauthorizedSerialized).not.toContain('priv-paused');
  expect(unauthorizedSerialized).not.toContain(secretTitle);
  expect(unauthorizedSerialized).not.toContain('Dr Secret');
  expect(unauthorizedSerialized).not.toContain(secretPrompt);
  expect(unauthorizedSerialized).not.toContain(secretReason);
  expect(unauthorizedSerialized).not.toContain('Private conflict event');
  expect(unauthorizedSerialized).not.toContain('Secret paused item');
  expect(unauthorizedSerialized).not.toContain('person-key-secret');
  expect(
    unauthorizedBatch.items.filter((item) => item.kind === 'signal' && item.signalType === 'calendar-availability'),
  ).toHaveLength(0);
  expect(
    unauthorizedBatch.items.filter((item) => item.kind === 'signal' && item.signalType === 'calendar-conflict'),
  ).toHaveLength(0);
  expect(schedule.status === 'ok' && schedule.busy).not.toHaveBeenCalledWith('priv-1');
  expect(schedule.status === 'ok' && schedule.busy).not.toHaveBeenCalledWith('priv-2');

  // Shared + peerTitleSafe event remains visible in org-seat audience
  const prepOpportunities = unauthorizedBatch.items.filter((item) => item.kind === 'opportunity');
  expect(prepOpportunities).toHaveLength(1);
  expect(prepOpportunities[0]?.references[0]?.resourceId).toBe('shared-safe');
  const safeApproaching = unauthorizedBatch.items.find(
    (item) => item.kind === 'signal' && item.signalType === 'calendar-commitment-approaching',
  );
  expect(safeApproaching && safeApproaching.kind === 'signal' && safeApproaching.summary).toContain('Team standup');
  expect(safeApproaching?.audience.scope).toBe('org-seat');
});

it('emits only deduplicated coarse availability buckets with no private IDs or exact timestamps when host grants availability', async () => {
  let events: CalendarEvent[] = [
    makeEvent({ id: 'priv-a', title: 'Doctor', revision: 7, nextDueAt: NOW_MS + 40 * MINUTE }),
    makeEvent({ id: 'priv-b', title: 'Lawyer', revision: 3, nextDueAt: NOW_MS + 50 * MINUTE }),
    makeEvent({
      id: 'priv-paused',
      title: 'Private paused',
      status: 'paused',
      pauseReason: 'medical',
      updatedAt: NOW_MS - 5 * MINUTE,
      nextDueAt: null,
    }),
    makeEvent({
      id: 'shared-safe',
      title: 'Team standup',
      nextDueAt: NOW_MS + 120 * MINUTE,
      centralJob: {
        origin: { hostId: 'h', owner: SESSION_OWNER },
        lane: { securityScope: 's', setupDigest: 'd' },
        visibility: 'shared',
      },
      peerTitleSafe: true,
    }),
  ];
  const contributor = createCalendarIntelligenceContributor({
    owner: OWNER,
    ownedSchedule: async () => makeSchedule(events),
  });
  const grantedAuth = orgAuthority({ grants: [CALENDAR_AVAILABILITY_GRANT], authorityFingerprint: 'fp-org-avail' });

  const first = await collectValid(contributor, { authority: grantedAuth });
  const serialized = JSON.stringify(first);

  expect(serialized).not.toContain('priv-a');
  expect(serialized).not.toContain('priv-b');
  expect(serialized).not.toContain('priv-paused');
  expect(serialized).not.toContain('Doctor');
  expect(serialized).not.toContain('Lawyer');
  expect(serialized).not.toContain('Private paused');
  expect(serialized).not.toContain('medical');
  // Exact timestamps (10:40 / 10:50) must not leak
  expect(serialized).not.toContain(new Date(NOW_MS + 40 * MINUTE).toISOString());
  expect(serialized).not.toContain(new Date(NOW_MS + 50 * MINUTE).toISOString());

  // Both private events fall in the same 10:00-12:00 hour bucket -> deduplicated to 1 coarse signal
  const availability = first.items.filter(
    (item) => item.kind === 'signal' && item.signalType === 'calendar-availability',
  );
  expect(availability).toHaveLength(1);
  const availSignal = availability[0]!;
  expect(availSignal.audience.scope).toBe('org-seat');
  expect(availSignal.audience.seatId).toBe('seat-eng');
  expect(availSignal.kind === 'signal' && availSignal.measurement).toBeUndefined();
  expect(availSignal.correlationKeys).toBeUndefined();
  expect(availSignal.kind === 'signal' && availSignal.window?.startAt).toBe(new Date(NOW_MS).toISOString());
  expect(availSignal.kind === 'signal' && availSignal.window?.endAt).toBe(new Date(NOW_MS + 2 * HOUR).toISOString());
  expect(availSignal.kind === 'signal' && availSignal.window?.label).toBeUndefined();

  // No private conflict or prep opportunity
  expect(first.items.filter((item) => item.kind === 'signal' && item.signalType === 'calendar-conflict')).toHaveLength(
    0,
  );

  // Moving private event to a later hour retracts the old opaque bucket via removedIds without leaking private IDs
  events = [
    makeEvent({ id: 'priv-a', title: 'Doctor', revision: 8, nextDueAt: NOW_MS + 3 * HOUR + 15 * MINUTE }),
    events[3]!,
  ];
  const second = await collectValid(contributor, { authority: grantedAuth, cursor: first.nextCursor });
  expect(second.isDelta).toBe(true);
  expect(second.removedIds).toContain(availSignal.id);
  expect(JSON.stringify(second)).not.toContain('priv-a');
});

it('tracks revisions, cancellations, pauses, and removedIds with delta cursor while isolating mismatched fingerprints', async () => {
  let events: CalendarEvent[] = [
    makeEvent({ id: 'evt-a', title: 'Alpha', revision: 1, nextDueAt: NOW_MS + 60 * MINUTE }),
    makeEvent({ id: 'evt-b', title: 'Beta', revision: 1, nextDueAt: NOW_MS + 90 * MINUTE }),
  ];
  const contributor = createCalendarIntelligenceContributor({
    owner: OWNER,
    ownedSchedule: async () => makeSchedule(events),
  });

  const first = await collectValid(contributor);
  expect(first.isDelta).toBe(false);
  expect(first.nextCursor).toBeDefined();

  // Revise evt-a, cancel evt-b
  events = [
    makeEvent({ id: 'evt-a', title: 'Alpha revised', revision: 2, nextDueAt: NOW_MS + 60 * MINUTE }),
    makeEvent({
      id: 'evt-b',
      title: 'Beta',
      revision: 2,
      status: 'cancelled',
      nextDueAt: null,
      updatedAt: NOW_MS - 1 * MINUTE,
    }),
  ];
  const second = await collectValid(contributor, { cursor: first.nextCursor });
  expect(second.isDelta).toBe(true);
  expect(second.items.some((item) => item.kind === 'signal' && item.signalType === 'calendar-commitment-revised')).toBe(
    true,
  );
  expect(
    second.items.some((item) => item.kind === 'signal' && item.signalType === 'calendar-commitment-cancelled'),
  ).toBe(true);
  expect(second.items.some((item) => item.kind === 'suppression' && item.reason === 'not-actionable')).toBe(true);
  expect(second.removedIds?.length).toBeGreaterThan(0);

  // Steady-state delta poll with no changes must still emit explicit removedIds: [] (required by collector contract)
  const settled = await collectValid(contributor, { cursor: second.nextCursor });
  expect(settled.isDelta).toBe(true);
  expect(settled.removedIds).toEqual(['po-calendar:revised:evt-a:2']);
  const unchanged = await collectValid(contributor, { cursor: settled.nextCursor });
  expect(unchanged.isDelta).toBe(true);
  expect(unchanged.removedIds).toEqual([]);

  // Cursor from another authority fingerprint must be ignored (no cross-lane removedIds leak)
  const crossLane = await collectValid(contributor, {
    authority: orgAuthority({ authorityFingerprint: 'fp-other' }),
    cursor: first.nextCursor,
  });
  expect(crossLane.isDelta).toBe(false);
  expect(crossLane.removedIds).toBeUndefined();

  // Malformed cursor falls back safely to full collection
  const badCursor = await collectValid(contributor, { cursor: '{not-json' });
  expect(badCursor.isDelta).toBe(false);
});

it('excludes peer events and retired wake timers, and fails closed on owner mismatch, unavailable schedule, and errors', async () => {
  const schedule = makeSchedule([
    makeEvent({ id: 'mine', title: 'Mine', nextDueAt: NOW_MS + 60 * MINUTE }),
    makeEvent({ id: 'peer', title: 'Peer', owner: { ...SESSION_OWNER, sessionId: 'other-session' } }),
    makeEvent({ id: 'workspace', title: 'Workspace', owner: { level: 'workspace', workspaceId: OWNER.workspaceId } }),
    makeEvent({ id: 'fallback', title: 'Fallback', source: CALENDAR_ASSISTANT_FALLBACK_SOURCE }),
    makeEvent({ id: 'routine', title: 'Routine', source: CALENDAR_ASSISTANT_ROUTINE_SOURCE }),
  ]);
  const contributor = createCalendarIntelligenceContributor({
    owner: OWNER,
    ownedSchedule: async () => schedule,
  });

  const batch = await collectValid(contributor);
  const serialized = JSON.stringify(batch);
  expect(serialized).toContain('Mine');
  expect(serialized).not.toContain('Peer');
  expect(serialized).not.toContain('Workspace');
  expect(serialized).not.toContain('Fallback');
  expect(serialized).not.toContain('Routine');

  // Mismatched sessionId or workspaceId fails closed
  await expect(collectValid(contributor, { authority: authority({ sessionId: 'wrong-session' }) })).rejects.toThrow(
    'session does not match',
  );
  await expect(collectValid(contributor, { authority: authority({ workspaceId: 'wrong-ws' }) })).rejects.toThrow(
    'workspace does not match',
  );

  // Invalid timestamp fails explicitly
  await expect(collectValid(contributor, { now: 'not-a-timestamp' })).rejects.toThrow(
    'Invalid intelligence collection timestamp',
  );

  // Unavailable schedule never returns empty success
  const unavailable = createCalendarIntelligenceContributor({
    owner: OWNER,
    ownedSchedule: async () => makeSchedule('unavailable'),
  });
  await expect(collectValid(unavailable)).rejects.toThrow('central down');

  // Busy read error propagates
  const busyFail = createCalendarIntelligenceContributor({
    owner: OWNER,
    ownedSchedule: async () => makeSchedule([makeEvent()], new Error('busy query failed')),
  });
  await expect(collectValid(busyFail)).rejects.toThrow('busy query failed');
});

it('skips busy reads when active event count exceeds 200', async () => {
  const many = Array.from({ length: 201 }, (_, index) =>
    makeEvent({ id: `e-${index}`, nextDueAt: NOW_MS + 20 * HOUR }),
  );
  const schedule = makeSchedule(many, true);
  const contributor = createCalendarIntelligenceContributor({
    owner: OWNER,
    ownedSchedule: async () => schedule,
  });

  await collectValid(contributor);
  expect(schedule.status === 'ok' && schedule.busy).not.toHaveBeenCalled();
});

it('aborts promptly when signal is already aborted or aborts during busy checks', async () => {
  const preAborted = new AbortController();
  preAborted.abort(new Error('cancelled before start'));
  const ownedSchedule = vi.fn(async () => makeSchedule([makeEvent()]));
  const contributor = createCalendarIntelligenceContributor({ owner: OWNER, ownedSchedule });

  await expect(collectValid(contributor, { signal: preAborted.signal })).rejects.toThrow('cancelled before start');
  expect(ownedSchedule).not.toHaveBeenCalled();

  const midAbort = new AbortController();
  let calls = 0;
  const midContributor = createCalendarIntelligenceContributor({
    owner: OWNER,
    ownedSchedule: async () =>
      makeSchedule([makeEvent({ id: 'first' }), makeEvent({ id: 'second' })], async () => {
        calls += 1;
        midAbort.abort(new Error('cancelled mid-collection'));
        return false;
      }),
  });
  await expect(collectValid(midContributor, { signal: midAbort.signal })).rejects.toThrow('cancelled mid-collection');
  expect(calls).toBe(1);
});

it('registers via optional scope.follow, tolerates absent foundation, and disposes cleanly with session lifecycle', async () => {
  const f = await scopeFixture();
  cleanup.push(() => f.store.close());
  const agent = {
    registerToolRestriction: vi.fn(() => ({ dispose: vi.fn() })),
    context: { selection: { state: { mode: [] } }, client: { setStatus: vi.fn() } },
    changeSelection: vi.fn(),
    assertActive: vi.fn(),
    subscribeSelection: vi.fn(() => () => {}),
    subscribeSession: vi.fn(() => () => {}),
  } as unknown as PoHeadlessHostService;

  // 1. Absent foundation: attach and dispose cleanly without error
  const stateAbsent = createCalendarSessionState(agent, f.root, OWNER);
  const scopeAbsent = await PoServerScope.open('session');
  cleanup.push(() => scopeAbsent.dispose());
  const detachAbsent = stateAbsent.attach(scopeAbsent);
  await stateAbsent.onStart();
  detachAbsent();
  await stateAbsent.onDispose();

  // 2. Bound foundation: registers contributor, disposes on detach, refuses collect after session dispose
  const state = createCalendarSessionState(agent, f.root, OWNER);
  const scope = await PoServerScope.open('session');
  cleanup.push(() => scope.dispose());
  const registered: IntelligenceContributorDefinition[] = [];
  const disposeSpy = vi.fn();
  const intelligence: PoIntelligenceService = {
    generation: 'gen-1',
    register(contributor) {
      registered.push(contributor);
      return { id: contributor.id, generation: 'gen-1', dispose: disposeSpy };
    },
    describe: () => [],
  };
  await scope.bind(PO_INTELLIGENCE_CONTRACT, intelligence);
  const detach = state.attach(scope);

  expect(registered).toHaveLength(1);
  expect(registered[0]!.id).toBe(CALENDAR_INTELLIGENCE_CONTRIBUTOR_ID);

  // Before dispose, collecting without an ownedSchedule fails closed (unavailable), not empty
  await expect(collectValid(registered[0]!)).rejects.toThrow('Calendar schedule is unavailable.');

  // Detach calls registration.dispose()
  detach();
  expect(disposeSpy).toHaveBeenCalledTimes(1);

  // After session dispose, assertAvailable refuses collection
  await state.onDispose();
  await expect(collectValid(registered[0]!)).rejects.toThrow('Calendar session is closed.');
});

it('enforces actual 8 KiB batch, 8 signal, 1,200 rendered char, cursor, and tombstone bounds', async () => {
  const utf8 = new TextEncoder();
  const renderedChars = (batch: Awaited<ReturnType<typeof collectValid>>) =>
    batch.items.reduce((total, item) => {
      switch (item.kind) {
        case 'signal':
          return total + item.summary.length + (item.window?.label?.length ?? 0);
        case 'opportunity':
          return total + item.summary.length + item.expectedBenefit.length;
        case 'guidance':
          return total + item.text.length;
        case 'direction':
          return total + item.desiredOutcome.length;
        case 'suppression':
        case 'inspection':
          return total;
      }
    }, 0);

  // Stress with 40 overlapping/approaching events with max-length multi-byte Unicode titles
  const unicodeTitle = '📅'.repeat(50);
  const stressEvents = Array.from({ length: 40 }, (_, index) =>
    makeEvent({
      id: `event-${String(index).padStart(3, '0')}-${'x'.repeat(24)}`,
      title: unicodeTitle,
      revision: index + 1,
      nextDueAt: NOW_MS + 20 * MINUTE + index * 10 * MINUTE,
    }),
  );
  const contributor = createCalendarIntelligenceContributor({
    owner: OWNER,
    ownedSchedule: async () => makeSchedule(stressEvents),
  });

  expect(contributor.maxSignalCount).toBe(CALENDAR_MAX_SIGNAL_COUNT);
  const stressBatch = await collectValid(contributor);
  const stressBytes = utf8.encode(JSON.stringify(stressBatch)).byteLength;
  const stressSignals = stressBatch.items.filter((item) => item.kind === 'signal').length;
  const stressChars = renderedChars(stressBatch);

  expect(stressBytes).toBeLessThanOrEqual(CALENDAR_MAX_BATCH_BYTES);
  expect(stressSignals).toBeLessThanOrEqual(CALENDAR_MAX_SIGNAL_COUNT);
  expect(stressChars).toBeLessThanOrEqual(CALENDAR_MAX_RENDERED_CHARS);

  // Cursor byte and entry count bounds across 250 owned events
  const manyEvents = Array.from({ length: 250 }, (_, index) =>
    makeEvent({
      id: `evt-${String(index).padStart(4, '0')}`,
      nextDueAt: NOW_MS + 20 * HOUR,
    }),
  );
  const cursorContributor = createCalendarIntelligenceContributor({
    owner: OWNER,
    ownedSchedule: async () => makeSchedule(manyEvents),
  });
  const cursorBatch = await collectValid(cursorContributor);
  expect(cursorBatch.nextCursor).toBeDefined();
  expect(utf8.encode(cursorBatch.nextCursor!).byteLength).toBeLessThanOrEqual(CALENDAR_MAX_CURSOR_BYTES);
  const parsedCursor = JSON.parse(cursorBatch.nextCursor!) as {
    rev: Record<string, number>;
    st: Record<string, string>;
    ids: string[];
  };
  expect(Object.keys(parsedCursor.rev).length).toBeLessThanOrEqual(CALENDAR_MAX_CURSOR_ENTRIES);
  expect(Object.keys(parsedCursor.st).length).toBeLessThanOrEqual(CALENDAR_MAX_CURSOR_ENTRIES);
  expect(parsedCursor.ids.length).toBeLessThanOrEqual(CALENDAR_MAX_CURSOR_ENTRIES);

  // Oversized cursor falls back safely to full collection
  const oversizedCursor = JSON.stringify({
    v: 1,
    fp: 'fp-private-1',
    rev: {},
    st: {},
    ids: Array.from({ length: 200 }, (_, i) => `id-${i}-${'a'.repeat(20)}`),
  });
  expect(utf8.encode(oversizedCursor).byteLength).toBeGreaterThan(CALENDAR_MAX_CURSOR_BYTES);
  const afterOversized = await collectValid(cursorContributor, { cursor: oversizedCursor });
  expect(afterOversized.isDelta).toBe(false);
  expect(afterOversized.removedIds).toBeUndefined();

  // Tombstone (removedIds) count and ID length bounds
  const tombstoneCursor = JSON.stringify({
    v: 1,
    fp: 'fp-private-1',
    rev: {},
    st: {},
    ids: [
      'z'.repeat(CALENDAR_MAX_TOMBSTONE_ID_LENGTH + 1),
      ...Array.from({ length: CALENDAR_MAX_CURSOR_ENTRIES }, (_, i) => `old-${i}`),
    ],
  });
  expect(utf8.encode(tombstoneCursor).byteLength).toBeLessThanOrEqual(CALENDAR_MAX_CURSOR_BYTES);
  const emptyContributor = createCalendarIntelligenceContributor({
    owner: OWNER,
    ownedSchedule: async () => makeSchedule([]),
  });
  const tombstoneBatch = await collectValid(emptyContributor, { cursor: tombstoneCursor });
  expect(tombstoneBatch.isDelta).toBe(true);
  expect(tombstoneBatch.removedIds).toBeDefined();
  expect(tombstoneBatch.removedIds!.length).toBeLessThanOrEqual(CALENDAR_MAX_REMOVED_IDS);
  expect(tombstoneBatch.removedIds!.every((id) => id.length <= CALENDAR_MAX_TOMBSTONE_ID_LENGTH)).toBe(true);
  expect(utf8.encode(JSON.stringify(tombstoneBatch)).byteLength).toBeLessThanOrEqual(CALENDAR_MAX_BATCH_BYTES);
});
