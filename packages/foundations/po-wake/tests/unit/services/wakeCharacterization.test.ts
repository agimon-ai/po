import type { ParentContextCursor } from '@agimon-ai/po-core/childSession';
import { AGENT_SETTLED_ENTRY_TYPE } from '@agimon-ai/po-core/headless';
import { describe, expect, it, vi } from 'vitest';

import { WAKE_SETUP_TYPE } from '../../../src/constants/wake';
import type { WakeProvider, WakeRecord } from '../../../src/schemas/wakeRecords';
import { createWake, readWakeRecords, ROUTINE_QUIET_MS, WAKE_ROUTINE_TYPE } from '../../../src/services/wake';
import type { WakeEvaluationRequest, WakeEvaluationResult } from '../../../src/services/wake/type';
import type { WakeDeadline, WakePlan } from '../../../src/services/wakeDeadlines/type';

const NOW = Date.UTC(2026, 0, 1, 12);
const HOUR = 3_600_000;

const event = (patch: Partial<WakeRecord> = {}): WakeRecord => ({
  source: '@agimon-ai/po-calendar',
  title: 'Check social',
  covers: false,
  line: '- Check social (every 1h)',
  ...patch,
});

const routine = (title: string, progress: string, patch: Partial<WakeRecord> = {}): WakeRecord => ({
  source: '@agimon-ai/po-task',
  title,
  covers: false,
  due: true,
  progress,
  line: `- ${title} (${progress})`,
  ...patch,
});

const rowFor = (
  slot: WakeDeadline['slot'],
  requestId = `req-${slot}`,
  patch: Partial<WakeDeadline> = {},
): WakeDeadline => ({
  workspaceId: 'w',
  sessionId: 's',
  slot,
  at: NOW,
  requestId,
  ...patch,
});

function fixture(
  options: {
    providers?: WakeProvider[];
    records?: WakeRecord[] | Error;
    wake?: { periodMs: number; prompt?: string };
    profileName?: string;
    evaluate?: (request: WakeEvaluationRequest) => Promise<WakeEvaluationResult>;
    admitResult?: unknown;
  } = {},
) {
  const entries: Record<string, unknown>[] = [{ id: '1', type: 'message', message: { role: 'user' } }];
  const custom: Record<string, unknown>[] = [];
  const admit = vi.fn(async () =>
    'admitResult' in options ? options.admitResult : { requestId: 'r', settled: new Promise<void>(() => {}) },
  );
  const session = {
    entriesNewestFirst: async function* () {
      yield* [...entries].reverse();
    },
    customSnapshot: async (type: string) => {
      const entry = custom.findLast((item) => item['customType'] === type);
      return { available: true, entry };
    },
    appendCustomEntry: vi.fn(async (customType: string, data: unknown) => {
      custom.push({ type: 'custom', customType, data });
    }),
    admitMessage: admit,
  };
  const state = {
    now: NOW,
    records: options.records ?? [],
    plan: undefined as WakeDeadline | undefined,
  };
  const schedule = vi.fn(async (_slot: string, _at: number, _preserve?: boolean) => undefined);
  const cancel = vi.fn(async () => undefined);
  const planned = async () => state.plan;
  const plan = vi.fn(async (_plan: WakePlan) => true);
  const dropModelPlan = vi.fn(async () => undefined);
  const defaultProvider: WakeProvider = {
    source: 'test',
    records: async () => {
      if (state.records instanceof Error) throw state.records;
      return state.records;
    },
  };
  const controller = new AbortController();
  const reopen = () =>
    createWake({
      readExecutionState: async () => ({
        isIdle: true,
        hasPendingMessages: false,
        awaitingInput: false,
        pendingApprovalCount: 0,
      }),
      trustedAssistant: () => ({}),
      providers: () => options.providers ?? [defaultProvider],
      timer: { schedule, cancel, planned, plan, dropModelPlan },
      completion: () => undefined,
      ...(options.evaluate ? { evaluate: options.evaluate } : {}),
      session: () => session as never,
      profile: () =>
        ({
          generation: 1,
          profileName: options.profileName,
          settings: options.wake ? { wake: options.wake } : undefined,
        }) as never,
      signal: controller.signal,
      now: () => state.now,
    });
  return { wake: reopen(), reopen, admit, schedule, cancel, custom, state };
}

const settle = (f: ReturnType<typeof fixture>, runId = 'run', entryIds = ['1']) => {
  f.custom.push({ customType: AGENT_SETTLED_ENTRY_TYPE, data: { runId, entryIds } });
  return f.wake.settled({ runId });
};

describe('wake pre-change characterization (plan 2A)', () => {
  describe('required provider unavailability (never empty)', () => {
    it('returns unavailable when provider.readState rejects even if records succeed', async () => {
      const providers: WakeProvider[] = [
        { source: 'ok', records: async () => [event()] },
        {
          source: 'bad-state',
          records: async () => [],
          readState: async () => {
            throw new Error('state store down');
          },
        },
      ];
      expect(await readWakeRecords(providers, NOW, HOUR)).toEqual({
        status: 'unavailable',
        reason: 'state store down',
      });
    });

    it('falls back to a generic reason when a provider rejects with a non-Error value', async () => {
      const providers: WakeProvider[] = [
        {
          source: 'bad-throw',
          records: async () => {
            throw 'opaque failure';
          },
        },
      ];
      expect(await readWakeRecords(providers, NOW, HOUR)).toEqual({
        status: 'unavailable',
        reason: 'Wake records are unavailable.',
      });
    });

    it('keeps scheduling reminder behind a pending self plan when settle read is unavailable', async () => {
      const f = fixture({ records: new Error('provider down') });
      f.state.plan = rowFor('self', 'self-1', { at: NOW + 2 * HOUR, prompt: 'Check back later.' });
      expect(await settle(f)).toBe('unavailable');
      expect(f.schedule).toHaveBeenCalledWith('reminder', NOW + 3 * HOUR);
      expect(f.admit).not.toHaveBeenCalled();
    });
  });

  describe('covers', () => {
    it('takes precedence over pending setup and explicit profile wake prompt on reminder due', async () => {
      const providers: WakeProvider[] = [
        {
          source: 'setup-provider',
          records: async () => [event({ covers: true })],
          readState: async () => ({
            fallbackCovered: false,
            setup: { key: 'setup:v1', lines: ['Complete setup now.'] },
          }),
        },
      ];
      const f = fixture({
        providers,
        wake: { periodMs: HOUR, prompt: 'Run explicit check-in.' },
      });
      expect(await f.wake.due(rowFor('reminder'), async () => true)).toEqual({ nextAt: NOW + HOUR });
      expect(f.admit).not.toHaveBeenCalled();
      expect(f.custom.some((entry) => entry['customType'] === WAKE_SETUP_TYPE)).toBe(false);
    });
  });

  describe('fallbackCovered', () => {
    it('audits empty answers separately from provider gaps and never suppresses a stall', async () => {
      const covering = {
        source: 'covering',
        records: async () => [],
        readState: async () => ({ fallbackCovered: true }),
      };
      expect(await readWakeRecords([covering], NOW, HOUR)).toMatchObject({
        sourceCoverage: { sources: 1, empty: 1, covered: 1, gaps: 0 },
        providerFallbackCovered: true,
      });
      const stalled: WakeProvider = {
        source: 'stalled',
        records: async () => [event({ obstacle: 'untracked', covers: false })],
      };
      for (const other of [
        stalled,
        { ...covering, source: 'gap', readState: async () => ({ fallbackCovered: false }) },
      ]) {
        const providers = [covering, other];
        expect(await readWakeRecords(providers, NOW, HOUR)).toMatchObject({
          sourceCoverage: { sources: 2, covered: 1, gaps: 1 },
          providerFallbackCovered: false,
        });
        const f = fixture({ providers });
        await f.wake.due(rowFor('reminder'), async () => true);
        expect(f.admit).toHaveBeenCalledOnce();
      }
    });

    it('is cleared when any record across any provider is due', async () => {
      const providers: WakeProvider[] = [
        { source: 'covering', records: async () => [], readState: async () => ({ fallbackCovered: true }) },
        { source: 'due-source', records: async () => [routine('Inbox', '0/1')] },
      ];
      const read = await readWakeRecords(providers, NOW, HOUR);
      expect(read.status).toBe('ok');
      if (read.status === 'ok') {
        expect(read.providerFallbackCovered).toBe(false);
      }
    });

    it('clamps reminder nextAt to the earliest future dueAt when shorter than horizon', async () => {
      const soon = NOW + 10 * 60_000;
      const providers: WakeProvider[] = [
        {
          source: 'covering',
          records: async () => [event({ dueAt: soon }), event({ dueAt: NOW + 5 * HOUR })],
          readState: async () => ({ fallbackCovered: true }),
        },
      ];
      const f = fixture({ providers });
      expect(await f.wake.due(rowFor('reminder'), async () => true)).toEqual({ nextAt: soon });
      expect(f.admit).not.toHaveBeenCalled();
    });
  });

  describe('pending setup and profile wake prompt exceptions', () => {
    it('keeps reminder armed for an explicit prompt and cancels it for a whitespace-only prompt', async () => {
      const providers: WakeProvider[] = [
        { source: 'covering', records: async () => [], readState: async () => ({ fallbackCovered: true }) },
      ];
      const withPrompt = fixture({ providers, wake: { periodMs: HOUR, prompt: 'Check deploys.' } });
      expect(await settle(withPrompt)).toBe('covered');
      expect(withPrompt.cancel).not.toHaveBeenCalledWith('reminder');
      expect(withPrompt.schedule).toHaveBeenCalledWith('reminder', NOW + HOUR);

      const whitespacePrompt = fixture({ providers, wake: { periodMs: HOUR, prompt: '   ' } });
      expect(await settle(whitespacePrompt)).toBe('covered');
      expect(whitespacePrompt.cancel).toHaveBeenCalledWith('reminder');
      expect(await whitespacePrompt.wake.due(rowFor('reminder', 'rem-ws'), async () => true)).toEqual({
        nextAt: NOW + HOUR,
      });
      expect(whitespacePrompt.admit).not.toHaveBeenCalled();
    });

    it('normalizes setup entries by trimming keys, skipping blank entries, truncating lines, and capping at two lines', async () => {
      const longLine = `  ${'x'.repeat(260)}  `;
      const providers: WakeProvider[] = [
        {
          source: 'blank-key',
          records: async () => [],
          readState: async () => ({ setup: { key: '   ', lines: ['Ignored'] } }),
        },
        {
          source: 'blank-lines',
          records: async () => [],
          readState: async () => ({ setup: { key: 'k1', lines: ['   ', ''] } }),
        },
        {
          source: 'trimmed',
          records: async () => [],
          readState: async () => ({ setup: { key: '  k2  ', lines: ['  ', longLine, 'Second line', 'Third line'] } }),
        },
      ];
      const read = await readWakeRecords(providers, NOW, HOUR);
      expect(read.status).toBe('ok');
      if (read.status === 'ok') {
        expect(read.setups).toEqual([{ source: 'trimmed', key: 'k2', lines: ['x'.repeat(240), 'Second line'] }]);
      }
    });
  });

  describe('linkedObjectiveWindow', () => {
    it('keeps the objective as primary line and shares one summary slot even when the linked task precedes it', async () => {
      const window = { id: 'obj-1', start: NOW - HOUR, end: NOW + HOUR };
      const linkedTask = routine('Task first', '1', { linkedObjectiveWindow: window });
      const objective = routine('Objective second', 'open', { source: 'objectives', objectiveWindow: window });
      const extras = Array.from({ length: 7 }, (_, index) => routine(`Extra ${index}`, 'due'));
      const f = fixture({ records: [linkedTask, objective, ...extras] });
      await f.wake.due(rowFor('routine'), async () => true);
      const text = (f.admit.mock.calls[0] as unknown as [{ text: string }])[0].text;
      expect(text).toContain('- Objective second (open) · - Task first (1)');
      expect(text).toContain('Extra 6');
      expect(text).not.toContain('more due');
    });
  });

  describe('waitingObjectiveWindow', () => {
    it('suppresses a due linkedObjectiveWindow task while keeping the waiting record dueAt transition', async () => {
      const window = { id: 'wait-1', start: NOW - HOUR, end: NOW + HOUR };
      const waitEnd = NOW + 30 * 60_000;
      const linkedTask = routine('Linked task', 'due', { linkedObjectiveWindow: window });
      const blocker = routine('Waiting task', 'blocked', {
        due: false,
        waitingObjectiveWindow: window,
        dueAt: waitEnd,
      });
      const f = fixture({ records: [linkedTask, blocker] });
      const result = await f.wake.due(rowFor('routine'), async () => true);
      expect(result).toEqual({ nextAt: waitEnd });
      expect(f.admit).not.toHaveBeenCalled();
    });
  });

  describe('pending self-plan ordering', () => {
    it('holds reminder behind a matching-profile self plan even when covers and fallbackCovered are true', async () => {
      const providers: WakeProvider[] = [
        {
          source: 'covering',
          records: async () => [event({ covers: true })],
          readState: async () => ({ fallbackCovered: true }),
        },
      ];
      const f = fixture({ providers, profileName: 'work' });
      f.state.plan = rowFor('self', 'self-work', { at: NOW + 2 * HOUR, profile: 'work', prompt: 'Check work.' });
      expect(await f.wake.due(rowFor('reminder'), async () => true)).toEqual({ nextAt: NOW + 3 * HOUR });
      expect(f.admit).not.toHaveBeenCalled();
    });

    it('ignores a pending self plan from a different profile when checking reminder', async () => {
      const f = fixture({ profileName: 'work' });
      f.state.plan = rowFor('self', 'self-home', { at: NOW + 2 * HOUR, profile: 'home', prompt: 'Check home.' });
      const result = await f.wake.due(rowFor('reminder'), async () => true);
      expect(result).toEqual({ nextAt: NOW + HOUR, settled: expect.any(Promise) });
      expect(f.admit).toHaveBeenCalledTimes(1);
    });
  });

  describe('15-minute ROUTINE_QUIET_MS', () => {
    it('locks ROUTINE_QUIET_MS to 15 minutes and defers terminal evaluator failures by slot cadence', async () => {
      expect(ROUTINE_QUIET_MS).toBe(15 * 60 * 1000);
      const f = fixture({
        records: [routine('Daily review', 'due')],
        evaluate: async () => ({ status: 'unavailable', reason: 'unavailable', defer: true }),
      });
      expect(await f.wake.due(rowFor('routine', 'rout-defer'), async () => true)).toEqual({
        nextAt: NOW + ROUTINE_QUIET_MS,
      });
      expect(await f.wake.due(rowFor('reminder', 'rem-defer'), async () => true)).toEqual({
        nextAt: NOW + HOUR,
      });
      expect(f.admit).not.toHaveBeenCalled();
    });
  });

  describe('deliveryKey', () => {
    it('scopes deduplication by source and deliveryKey rather than mutable title or prompt', async () => {
      const first = routine('Title A', '0/1', { source: 'src-a', deliveryKey: 'gap-1', line: '- A', prompt: 'Do A' });
      const f = fixture({ records: [first] });
      await f.wake.due(rowFor('routine', 'rout-1'), async () => true);
      expect(f.admit).toHaveBeenCalledTimes(1);

      // Same source + deliveryKey with changed metadata remains delivered.
      f.state.records = [
        routine('Title B', '1/2', { source: 'src-a', deliveryKey: 'gap-1', line: '- B', prompt: 'Do B' }),
      ];
      await f.wake.due(rowFor('routine', 'rout-2'), async () => true);
      expect(f.admit).toHaveBeenCalledTimes(1);

      // Same deliveryKey from a different source is treated as distinct and admitted.
      f.state.records = [
        routine('Title C', '0/1', { source: 'src-b', deliveryKey: 'gap-1', line: '- C', prompt: 'Do C' }),
      ];
      await f.wake.due(rowFor('routine', 'rout-3'), async () => true);
      expect(f.admit).toHaveBeenCalledTimes(2);

      // Changing deliveryKey on the same source and title makes it pending again.
      f.state.records = [
        routine('Title A', '0/1', { source: 'src-a', deliveryKey: 'gap-2', line: '- A', prompt: 'Do A' }),
      ];
      await f.wake.due(rowFor('routine', 'rout-4'), async () => true);
      expect(f.admit).toHaveBeenCalledTimes(3);
    });
  });

  describe('isCurrent()', () => {
    it('skips awaitingAck replay while isCurrent() is false and drops awaitingAck on the journaled snapshot', async () => {
      let current = false;
      const delivered = vi.fn(async () => undefined).mockRejectedValueOnce(new Error('ack failed'));
      const entry = routine('Acked task', 'due', {
        deliveryKey: 'ack-key',
        isCurrent: async () => current,
        delivered,
      });
      const f = fixture({ records: [entry] });
      const row = rowFor('routine', 'rout-ack');

      // Initial admission succeeds, ack throws after awaitingAck is persisted.
      current = true;
      await expect(f.wake.due(row, async () => true)).rejects.toThrow('ack failed');
      expect(f.admit).toHaveBeenCalledTimes(1);
      expect(delivered).toHaveBeenCalledTimes(1);

      // While stale, replay skips delivered() and routineBatch reports changed (awaitingAck.size > 0),
      // so due() writes a new WAKE_ROUTINE_TYPE snapshot without awaitingAck.
      current = false;
      await f.reopen().due(row, async () => true);
      expect(f.admit).toHaveBeenCalledTimes(1);
      expect(delivered).toHaveBeenCalledTimes(1);
      const lastRoutine = f.custom.findLast((item) => item['customType'] === WAKE_ROUTINE_TYPE)?.['data'] as Record<
        string,
        unknown
      >;
      expect(lastRoutine?.['awaitingAck']).toBeUndefined();

      // A later pass once current again does not re-admit and does not replay the dropped awaitingAck.
      current = true;
      await f.reopen().due(row, async () => true);
      expect(f.admit).toHaveBeenCalledTimes(1);
      expect(delivered).toHaveBeenCalledTimes(1);
    });

    it('returns retry without admitting or calling delivered() when isCurrent() turns false during evaluation', async () => {
      let current = true;
      const delivered = vi.fn(async () => undefined);
      const entry = routine('Changing task', 'due', {
        deliveryKey: 'eval-key',
        isCurrent: async () => current,
        delivered,
      });
      const f = fixture({
        records: [entry],
        evaluate: async () => {
          current = false;
          return {
            status: 'act',
            decision: { shouldAct: true, action: 'Act now.' },
            syncedCursor: 1 as ParentContextCursor,
          };
        },
      });
      expect(await f.wake.due(rowFor('routine', 'rout-stale-eval'), async () => true)).toEqual({ retry: true });
      expect(f.admit).not.toHaveBeenCalled();
      expect(delivered).not.toHaveBeenCalled();
    });
  });

  describe('delivered()', () => {
    it('never calls delivered() or journals a routine receipt when admitMessage returns false', async () => {
      const delivered = vi.fn(async () => undefined);
      const entry = routine('Refused task', 'due', { deliveryKey: 'refused-key', delivered });
      const f = fixture({ records: [entry], admitResult: false });
      expect(await f.wake.due(rowFor('routine', 'rout-refused'), async () => true)).toEqual({});
      expect(delivered).not.toHaveBeenCalled();
      expect(f.custom.some((item) => item['customType'] === WAKE_ROUTINE_TYPE)).toBe(false);
    });
  });
});
