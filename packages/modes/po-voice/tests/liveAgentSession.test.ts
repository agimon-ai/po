import type { PoVoicePromptRequest } from '@agimon-ai/po-core/headless';
import { Clock, Context, Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { LiveAgentSession } from '../src/services/liveAgentSession';
import { VoiceHistory } from '../src/services/liveAgentSession/checkpoint';
import { liveAdmission } from './liveAdmission';

const base = 'http://voice.test';
const headers = { authorization: 'Bearer hub-secret' };
function get(path: string, authorized = true): Request {
  return new Request(`${base}${path}`, { headers: authorized ? headers : {} });
}
function post(path: string, body: object): Request {
  return new Request(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
}

describe('indexed Voice journal', () => {
  it('reopens the same conversation for Fast, main and Live without a second transcript or wake', async () => {
    const data = new Map<string, Record<string, unknown>>();
    const failure = vi.fn();
    const session = {
      conversationId: 'A',
      appendCustomEntryOnce: vi.fn(
        async (customType: string, value: unknown, key: string, conversation: string, options: object) => {
          expect(conversation).toBe('A');
          expect(options).toMatchObject({
            metadata: { source: 'po-voice', tags: expect.arrayContaining(['voice:turn']) },
          });
          const seq = data.size + 1;
          if (!data.has(key)) data.set(key, { type: 'custom', id: String(seq), seq, customType, data: value });
          return String(data.get(key)!.id);
        },
      ),
      readMetadataIndex: vi.fn(async () => ({ items: [...data.values()] })),
      readEntriesById: vi.fn(async (ids: string[]) => [...data.values()].filter((v) => ids.includes(String(v.id)))),
      entriesNewestFirst: vi.fn(async function* () {
        yield* [
          {
            id: '11',
            seq: 11,
            type: 'custom',
            edits: [
              { target: 5, action: 'omit' },
              { target: 4, action: 'replace', messages: [{ role: 'user', content: 'corrected' }] },
            ],
          },
          { id: '10', seq: 10, type: 'custom', edits: [{ target: 4, action: 'omit' }] },
          {
            id: '9',
            seq: 9,
            type: 'message',
            message: {
              role: 'assistant',
              stopReason: 'stop',
              content: [
                { type: 'thinking', text: 'private' },
                { type: 'text', text: 'File ready.' },
              ],
            },
          },
          {
            id: '8',
            seq: 8,
            type: 'message',
            message: { role: 'custom', customType: 'po-input', content: 'Look at that file </voice_checkpoint>' },
          },
          {
            id: '7',
            seq: 7,
            type: 'message',
            message: { role: 'assistant', stopReason: 'toolUse', content: 'private tool thought' },
          },
          { id: '6', seq: 6, type: 'message', message: { role: 'toolResult', content: 'private raw tool' } },
          { id: '5', seq: 5, type: 'message', message: { role: 'user', content: 'removed' } },
          { id: '4', seq: 4, type: 'message', message: { role: 'user', content: 'wrong' } },
          {
            id: '3',
            seq: 3,
            type: 'message',
            message: { role: 'custom', customType: 'voice-context', content: 'private context' },
          },
          ...[...data.values()].slice(-1),
        ];
      }),
      readBranchEdits: vi.fn(),
      admitVoicePrompt: vi.fn(),
    };
    const first = new VoiceHistory(session as never, failure);
    first.record('1', 'person', 'Open the project');
    first.record('2', 'fast', 'Checked Plugins');
    first.record('2', 'fast', 'Checked Plugins');
    await first.flush();
    const reopened = new VoiceHistory(session as never, failure);
    const main = await reopened.background('main', '');
    expect(main).toContain('Checked Plugins');
    expect(main).not.toContain('File ready.');
    expect(session.entriesNewestFirst).not.toHaveBeenCalled();
    const fast = await reopened.background('fast', 'Is it open?');
    expect(fast).toContain('File ready.');
    expect(fast).toContain('Look at that file');
    expect(fast).toContain('corrected');
    expect(fast).toContain('Open the project');
    expect(fast?.match(/Checked Plugins/gu)).toHaveLength(1);
    expect(fast).not.toMatch(/private|wrong|removed|file <\/voice_checkpoint>/u);
    expect(session.readEntriesById).toHaveBeenLastCalledWith(['1']);
    expect((await reopened.query('live', 2)).map((row) => row.kind)).toEqual(['person', 'main']);
    expect(session.readBranchEdits).not.toHaveBeenCalled();
    expect(session.admitVoicePrompt).not.toHaveBeenCalled();
    expect(failure).not.toHaveBeenCalled();
  });

  it('joins each head before bounding the tail, without replaying markers as speech', async () => {
    const rows = ['person', 'direction', 'fast', 'handoff', ...Array<string>(120).fill('progress')].map(
      (kind, seq) => ({
        type: 'custom',
        customType: 'po-voice-turn',
        id: String(seq + 1),
        seq: seq + 1,
        metadata: { tags: ['voice:turn', 'voice:' + kind] },
        data: { kind, text: kind + ':' + seq },
      }),
    );
    const readEntriesById = vi.fn(async (ids: string[]) => rows.filter((r) => ids.includes(r.id)));
    const journal = new VoiceHistory(
      {
        conversationId: 'one',
        readEntriesById,
        readMetadataIndex: async () => ({ items: rows.map(({ id, seq, metadata }) => ({ id, seq, metadata })) }),
        async *entriesNewestFirst() {
          yield* rows.slice(-100).reverse();
        },
      } as never,
      vi.fn(),
    );
    for (const view of ['fast', 'main'] as const) {
      const text = await journal.background(view, '');
      for (const head of ['person:0', 'direction:1', 'fast:2', 'handoff:3', 'progress:123'])
        expect(text).toContain(head);
      expect(text).not.toContain('progress:122');
      expect(readEntriesById.mock.lastCall![0].length).toBeLessThanOrEqual(5);
    }
    expect(await journal.background('fast', 'person:0')).not.toContain('person:0');
    expect((await journal.query('live', 8)).map((row) => row.kind)).toEqual(['person', 'fast', 'handoff']);
  });

  it('keeps the native conversation in Fast and the latest review heads in both views during a marker burst', async () => {
    const journal = new VoiceHistory(
      {
        async *entriesNewestFirst() {
          for (let i = 24; i > 0; i--) {
            const kind = i % 2 ? 'direction' : 'progress';
            yield {
              id: String(i + 2),
              type: 'custom',
              customType: 'po-voice-turn',
              data: { kind, text: kind + ':' + i },
            };
          }
          yield { id: '2', type: 'message', message: { role: 'assistant', content: 'Leave the draft alone.' } };
          yield {
            id: '1',
            type: 'custom',
            customType: 'po-voice-turn',
            data: { kind: 'person', text: 'Take a tour.' },
          };
        },
      } as never,
      vi.fn(),
    );
    const fast = await journal.background('fast', '');
    const main = await journal.background('main', '');
    expect(fast).toContain('Leave the draft alone.');
    expect(main).not.toContain('Leave the draft alone.');
    for (const text of [fast, main]) {
      expect(text).toContain('Take a tour.');
      expect(text).toContain('progress:24');
      expect(text).toContain('direction:23');
      expect(text).not.toMatch(/progress:22|direction:21/u);
    }
  });
  it('keeps screen notes in the conversation, apart from the spoken turns, and reads back only recent ones', async () => {
    const rows: { id: string; customType: string; data: Record<string, unknown>; tags: string[] }[] = [];
    const failure = vi.fn();
    const session = {
      conversationId: 'one',
      appendCustomEntryOnce: vi.fn(
        async (
          customType: string,
          data: Record<string, unknown>,
          _key: string,
          _conversation: string,
          { metadata }: { metadata: { tags: string[] } },
        ) => {
          rows.push({ id: String(rows.length + 1), customType, data, tags: metadata.tags });
        },
      ),
      readMetadataIndex: vi.fn(async ({ tags }: { tags: string[] }) => ({
        items: rows.filter((row) => tags.every((tag) => row.tags.includes(tag))).map(({ id }) => ({ id })),
      })),
      readEntriesById: vi.fn(async (ids: string[]) => rows.filter(({ id }) => ids.includes(id))),
    };
    const journal = new VoiceHistory(session as never, failure);
    const arion = { name: 'Arion Top', value: '$69.95', page: 'Chrome: Tops' };
    journal.note(arion);
    journal.note({ name: 'Bella Dress' });
    await journal.flush();
    rows.push({
      id: '9',
      customType: 'po-voice-turn',
      data: { note: { name: 7 }, at: Date.now() },
      tags: ['voice:note'],
    });
    // A new instance reads what the last one wrote, as after a restart.
    const reopened = new VoiceHistory(session as never, failure);
    expect(await reopened.notes(Date.now() - 60_000)).toEqual([arion, { name: 'Bella Dress' }]);
    expect(await reopened.notes(Date.now() + 60_000)).toEqual([]);
    expect(rows.slice(0, 2).every((row) => !row.tags.includes('voice:turn'))).toBe(true);
    // Another conversation never gets them.
    session.readEntriesById.mockImplementationOnce(async (ids) => {
      session.conversationId = 'two';
      return rows.filter(({ id }) => ids.includes(id));
    });
    expect(await reopened.notes(0)).toEqual([]);
    expect(failure).not.toHaveBeenCalled();
  });

  it('caps reads even if the stream ignores its limit and ignores hidden or unrelated input', async () => {
    let scanned = 0;
    const session = {
      async *entriesNewestFirst() {
        for (let i = 0; i < 150; i++) {
          scanned++;
          yield {
            type: 'message',
            message:
              i === 0
                ? { role: 'custom', display: false, details: { relayId: 'old' }, content: 'hidden' }
                : { role: 'toolResult', content: 'private' },
          };
        }
      },
      readMetadataIndex: vi.fn(async () => ({ items: [{ id: '1' }] })),
      readEntriesById: vi.fn(async () => [
        { id: '1', type: 'custom', customType: 'po-voice-turn', data: { kind: 'fast', text: 'Checked' } },
        { id: '0', type: 'message', message: { role: 'user', content: 'not selected' } },
      ]),
    };
    const journal = new VoiceHistory(session as never, vi.fn());
    expect(await journal.query('fast', 8)).toEqual([{ kind: 'fast', text: 'Checked' }]);
    expect(scanned).toBe(100);
    expect(session.readMetadataIndex).toHaveBeenCalledWith({ tags: ['voice:turn'], source: 'po-voice' });
  });

  it('falls back on a stalled read and never continues storage work after the deadline', async () => {
    vi.useFakeTimers();
    try {
      const failure = vi.fn();
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const session = {
        readMetadataIndex: vi.fn(async () => {
          await pending;
          return { items: [{ id: '1' }] };
        }),
        readEntriesById: vi.fn(),
      };
      const journal = new VoiceHistory(session as never, failure);
      const read = journal.background('main', '', 'current context');
      await vi.advanceTimersByTimeAsync(751);
      expect(await read).toBe('current context');
      expect(failure).toHaveBeenCalledOnce();
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(session.readEntriesById).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs the query timeout under the caller-admitted runtime context', async () => {
    const sleep = vi.fn(() => Effect.void);
    let context = Context.empty();
    const failure = vi.fn();
    const session = {
      readMetadataIndex: vi.fn(() => new Promise<never>(() => {})),
      readEntriesById: vi.fn(),
    };
    const journal = new VoiceHistory(session as never, failure, () => context);
    context = Context.make(Clock.Clock, {
      currentTimeMillis: () => Date.now(),
      currentTimeNanos: () => BigInt(Date.now()) * 1_000_000n,
      currentTimeMillisUnsafe: () => Date.now(),
      currentTimeNanosUnsafe: () => BigInt(Date.now()) * 1_000_000n,
      sleep,
    } as unknown as Clock.Clock);
    expect(await journal.background('main', '', 'current context')).toBe('current context');
    expect(sleep).toHaveBeenCalledOnce();
    expect(failure).toHaveBeenCalledOnce();
  });

  it('unwraps Effect boundary failures on timeout and storage rejection', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const clock = Context.make(Clock.Clock, {
      currentTimeMillis: () => Date.now(),
      currentTimeNanos: () => BigInt(Date.now()) * 1_000_000n,
      currentTimeMillisUnsafe: () => Date.now(),
      currentTimeNanosUnsafe: () => BigInt(Date.now()) * 1_000_000n,
      sleep: () => Effect.void,
    } as unknown as Clock.Clock);
    const session = {
      readMetadataIndex: vi.fn(async () => {
        await pending;
        return { items: [{ id: '1' }] };
      }),
      readEntriesById: vi.fn(),
    };
    const journal = new VoiceHistory(session as never, vi.fn(), () => clock);
    await expect(journal.query('main', 8)).rejects.toThrow('Voice history timed out.');
    finish();
    await Promise.resolve();
    expect(session.readEntriesById).not.toHaveBeenCalled();

    const storageError = new Error('storage offline');
    const failing = new VoiceHistory(
      {
        readMetadataIndex: vi.fn(async () => {
          throw storageError;
        }),
        readEntriesById: vi.fn(),
      } as never,
      vi.fn(),
    );
    await expect(failing.query('main', 8)).rejects.toBe(storageError);
  });

  it('never writes queued work from an old conversation into the current one', async () => {
    const failure = vi.fn();
    const session = { conversationId: 'A', appendCustomEntryOnce: vi.fn() };
    const journal = new VoiceHistory(session as never, failure);
    journal.record('a', 'fast', 'Private to A');
    session.conversationId = 'B';
    journal.record('b', 'fast', 'Current answer', 'request-B');
    await journal.flush();
    expect(failure).toHaveBeenCalledOnce();
    expect(session.appendCustomEntryOnce).toHaveBeenCalledExactlyOnceWith(
      'po-voice-turn',
      { kind: 'fast', text: 'Current answer', at: expect.any(Number) },
      'voice:b',
      'B',
      { metadata: expect.objectContaining({ attrs: { requestId: 'request-B' } }) },
    );
  });

  it('discards late journal reads across navigation and does not turn read failures into handoffs', async () => {
    const failure = vi.fn();
    const session = {
      conversationId: 'A',
      entriesNewestFirst: vi.fn(async function* () {
        session.conversationId = 'B';
        yield { id: '1', seq: 1, type: 'message', message: { role: 'user', content: 'old' } };
      }),
    };
    const journal = new VoiceHistory(session as never, failure);
    expect(await journal.background('fast', 'next')).toBeUndefined();
    session.entriesNewestFirst.mockImplementationOnce(() => {
      throw Error('offline');
    });
    expect(await journal.background('fast', 'next', 'current context')).toBe('current context');
    expect(failure).toHaveBeenCalledOnce();
  });
});

describe('native Pi live agent adapter', () => {
  it('does not resurrect a closed route after asynchronous request decoding', async () => {
    const agent = new LiveAgentSession('source', 'hub-secret', vi.fn(liveAdmission('native-run')));
    const request = post('/live/agent/prepare', { activationId: 'a', routeGeneration: 1, transactionId: 'tx' });
    const pending = agent.fetch(request);
    agent.close();
    expect((await pending).status).toBe(503);
    expect(agent.selectedRoute).toBeUndefined();
  });

  it('admits through the real session callback, correlates native run and result, then fences the source', async () => {
    const admit = vi.fn(liveAdmission('native-run-1'));
    const agent = new LiveAgentSession('source', 'hub-secret', admit);
    expect((await agent.fetch(get('/live/agent', false))).status).toBe(404);
    const readiness = await agent.fetch(get('/live/agent'));
    expect(readiness.status).toBe(200);
    const incarnation = agent.sessionIncarnation;
    const route = {
      activationId: 'activation',
      routeGeneration: 1,
      transactionId: 'transaction',
      sessionIncarnation: incarnation,
    };
    expect((await agent.fetch(post('/live/agent/prepare', route))).status).toBe(200);
    expect(
      (
        await agent.fetch(
          post('/live/agent/admit', {
            ...route,
            requestId: 'provider-1',
            transcript: 'ask the agent',
            intent: 'immediate',
          }),
        )
      ).status,
    ).toBe(200);
    expect(admit).toHaveBeenCalledExactlyOnceWith(
      'ask the agent',
      undefined,
      expect.objectContaining({ requestedDelivery: 'steer' }),
    );
    const placed = admit.mock.calls[0]![2];
    expect(placed.isCurrent?.()).toBe(false);
    expect(placed.isRouteCurrent?.()).toBe(true);
    agent.onRunStart({ runId: 'native-run-1' });
    agent.onRunStart({ runId: 'native-run-1' }); // resume is not another admission
    agent.onTurnEnd({
      runId: 'native-run-1',
      turnId: 'tool-turn',
      message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: 'Internal tool work.' }] },
    });
    agent.onTurnEnd({
      runId: 'native-run-1',
      turnId: 'user-turn',
      message: { role: 'user', content: [{ type: 'text', text: 'User input.' }] },
    });
    agent.onTurnEnd({
      runId: 'native-run-1',
      turnId: 'turn-1',
      message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Native answer.' }] },
    });
    agent.onSettled({ runId: 'native-run-1' });
    agent.onSettled({ runId: 'unknown-run' });
    const results = await agent.fetch(
      get(`/live/agent/results?activationId=activation&routeGeneration=1&sessionIncarnation=${incarnation}&after=0`),
    );
    expect(await results.json()).toMatchObject({
      cursor: 1,
      activeRuns: [],
      events: [
        {
          requestIds: ['provider-1'],
          runId: 'native-run-1',
          turnId: 'turn-1',
          assistantText: 'Native answer.',
          sourceSessionId: 'source',
          sessionIncarnation: incarnation,
          status: 'completed',
        },
      ],
    });
    expect((await agent.fetch(post('/live/agent/results/ack', { ...route, cursor: 1 }))).status).toBe(204);
    expect((await agent.fetch(post('/live/agent/fence', route))).status).toBe(204);
    expect(placed.isRouteCurrent?.()).toBe(false);
    expect(
      (
        await agent.fetch(
          post('/live/agent/admit', { ...route, requestId: 'late', transcript: 'no', intent: 'immediate' }),
        )
      ).status,
    ).toBe(409);
    agent.close();
    expect((await agent.fetch(get('/live/agent'))).status).toBe(503);
  });

  it('fences held receipts across removal, typed work, and a new route reusing the provider ID', async () => {
    const admit = vi.fn<ConstructorParameters<typeof LiveAgentSession>[2]>(async (_text, _context, request) => ({
      requestId: request.requestId,
      requestedDelivery: 'steer',
      admissionKind: 'held_queue',
      heldEntryId: 'held',
      reason: 'approval_blocked',
    }));
    const agent = new LiveAgentSession('source', 'hub-secret', admit);
    const route = {
      activationId: 'activation',
      routeGeneration: 1,
      transactionId: 'tx',
      sessionIncarnation: agent.sessionIncarnation,
    };
    const submit = async (requestId: string) => {
      const response = await agent.fetch(
        post('/live/agent/admit', { ...route, requestId, transcript: 'work', intent: 'immediate' }),
      );
      expect(await response.json()).toMatchObject({
        admitted: true,
        requestId,
        heldEntryId: 'held',
        reason: 'approval_blocked',
      });
      return admit.mock.calls.at(-1)![2];
    };
    const prepare = () => agent.fetch(post('/live/agent/prepare', route));
    await prepare();
    const original = await submit('provider');
    await agent.fetch(post('/live/agent/fence', route));
    route.routeGeneration++;
    await prepare();
    const current = await submit('provider');
    const query =
      '/live/agent/results?activationId=activation&routeGeneration=2&after=0&sessionIncarnation=' +
      agent.sessionIncarnation;
    expect(await (await agent.fetch(get(query))).json()).toMatchObject({
      activeRuns: [],
      pendingRequestIds: ['provider'],
    });
    const receipt = {
      requestId: 'provider',
      requestedDelivery: 'steer',
      admissionKind: 'held_queue',
      heldEntryId: 'held',
    } as const;
    const placement = { ...receipt, effectivePlacement: 'nextTurn', entryId: 'entry', consumingRunId: 'typed' };
    agent.onRunStart({ runId: 'typed' });
    original.onPlacement?.(placement);
    current.onPlacement?.({ ...placement, heldEntryId: 'wrong' });
    agent.onSettled({ runId: 'typed' });
    current.onPlacement?.({ ...placement, consumingRunId: 'real' });
    current.onSettlement?.({ ...receipt, status: 'done' });
    agent.onSettled({ runId: 'real' });
    const removed = await submit('removed');
    for (const status of ['removed', 'disposed']) removed.onSettlement?.({ ...receipt, requestId: 'removed', status });
    removed.onPlacement?.({ ...placement, requestId: 'removed' });
    const results = await agent.fetch(
      get(
        '/live/agent/results?activationId=activation&routeGeneration=2&after=0&sessionIncarnation=' +
          agent.sessionIncarnation,
      ),
    );
    expect(await results.json()).toMatchObject({
      activeRuns: [],
      events: [
        { runId: 'typed', requestIds: [] },
        { runId: 'real', requestIds: ['provider'] },
        { kind: 'unplaced', status: 'failed', requestIds: ['removed'] },
      ],
    });
  });

  it('does not report uncertain native admission as accepted', async () => {
    const agent = new LiveAgentSession('source', 'hub-secret', async () => {
      throw new Error('native error');
    });
    const route = {
      activationId: 'activation',
      routeGeneration: 1,
      transactionId: 'transaction',
      sessionIncarnation: agent.sessionIncarnation,
    };
    await agent.fetch(post('/live/agent/prepare', route));
    expect(
      (
        await agent.fetch(
          post('/live/agent/admit', { ...route, requestId: 'provider-1', transcript: 'hello', intent: 'immediate' }),
        )
      ).status,
    ).toBe(503);
    agent.onRunStart({ runId: 'unrelated-run' });
    agent.onSettled({ runId: 'unrelated-run' });
    const results = await agent.fetch(
      get(
        `/live/agent/results?activationId=activation&routeGeneration=1&sessionIncarnation=${agent.sessionIncarnation}&after=0`,
      ),
    );
    expect(await results.json()).toMatchObject({ cursor: 1, events: [{ requestIds: [], runId: 'unrelated-run' }] });
  });

  it('streams new visible text as progress about every 200 ms, then the final, and stops at the cap', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const agent = new LiveAgentSession('source', 'hub-secret', liveAdmission('run-1'));
      const route = {
        activationId: 'activation',
        routeGeneration: 1,
        transactionId: 'transaction',
        sessionIncarnation: agent.sessionIncarnation,
      };
      await agent.fetch(post('/live/agent/prepare', route));
      await agent.fetch(
        post('/live/agent/admit', { ...route, requestId: 'r1', transcript: 'go', intent: 'immediate' }),
      );
      agent.onRunStart({ runId: 'run-1' });
      const update = (...content: object[]) => agent.onMessageUpdate({ message: { role: 'assistant', content } });
      update({ type: 'thinking', thinking: 'secret' }, { type: 'text', text: 'Check' });
      update({ type: 'thinking', thinking: 'secret' }, { type: 'text', text: 'Checking the build' });
      await vi.advanceTimersByTimeAsync(200);
      // The next turn streams a new message; its text is new even though it starts the same way.
      agent.onTurnEnd({ runId: 'run-1', message: { role: 'assistant', stopReason: 'toolUse', content: [] } });
      update({ type: 'text', text: 'Check passed. ' + 'x'.repeat(9_000) });
      update({ type: 'text', text: 'Check passed. ' + 'x'.repeat(9_100) });
      await vi.advanceTimersByTimeAsync(200);
      agent.onTurnEnd({
        runId: 'run-1',
        turnId: 'turn-2',
        message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'All good.' }] },
      });
      agent.onSettled({ runId: 'run-1' });
      const results = await agent.fetch(
        get(
          `/live/agent/results?activationId=activation&routeGeneration=1&sessionIncarnation=${agent.sessionIncarnation}&after=0`,
        ),
      );
      const { events } = (await results.json()) as {
        events: Array<{ kind?: string; assistantText?: string; requestIds: string[]; resultId: string }>;
      };
      expect(events.map((event) => event.kind)).toEqual(['progress', 'progress', undefined]);
      expect(events[0]).toMatchObject({ requestIds: ['r1'], assistantText: 'Checking the build' });
      expect(events[0]!.resultId).toMatch(/:run-1:progress:1$/u);
      expect(events[1]!.assistantText).toHaveLength(8_192 - 'Checking the build'.length);
      expect(events[2]).toMatchObject({ requestIds: ['r1'], assistantText: 'All good.' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops streamed text once Live has moved away from the session', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const agent = new LiveAgentSession('source', 'hub-secret', liveAdmission());
      const route = {
        activationId: 'activation',
        routeGeneration: 1,
        transactionId: 'transaction',
        sessionIncarnation: agent.sessionIncarnation,
      };
      await agent.fetch(post('/live/agent/prepare', route));
      agent.onRunStart({ runId: 'run-1' });
      agent.onMessageUpdate({ message: { role: 'assistant', content: [{ type: 'text', text: 'Working' }] } });
      expect((await agent.fetch(post('/live/agent/fence', route))).status).toBe(204);
      const onResult = vi.fn();
      agent.onResult = onResult;
      await vi.advanceTimersByTimeAsync(200);
      expect(onResult).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes the call context beside the words and refuses a request that passes 16 KiB with it', async () => {
    const admit = vi.fn(liveAdmission());
    const agent = new LiveAgentSession('source', 'hub-secret', admit);
    const route = {
      activationId: 'activation',
      routeGeneration: 1,
      transactionId: 'transaction',
      sessionIncarnation: agent.sessionIncarnation,
    };
    await agent.fetch(post('/live/agent/prepare', route));
    const request = { ...route, transcript: 'run the tests', intent: 'immediate' };
    const context = '<voice_context>…</voice_context>';
    expect((await agent.fetch(post('/live/agent/admit', { ...request, requestId: 'a', context }))).status).toBe(200);
    // The context travels beside the words, so the host can keep it out of the person's visible message.
    expect(admit).toHaveBeenCalledExactlyOnceWith(
      'run the tests',
      context,
      expect.objectContaining({ requestedDelivery: 'steer' }),
    );
    // 'é' is two UTF-8 bytes, so this passes the limit only with the context counted.
    const tooLong = { ...request, requestId: 'b', context: 'é'.repeat(8_190) };
    expect((await agent.fetch(post('/live/agent/admit', tooLong))).status).toBe(400);
    expect((await agent.fetch(post('/live/agent/admit', { ...request, requestId: 'c', context: 7 }))).status).toBe(400);
    expect(admit).toHaveBeenCalledOnce();
  });
  it('rejects stale routes and malformed admission while retaining aborted results', async () => {
    const agent = new LiveAgentSession('source', 'hub-secret', vi.fn(liveAdmission('native-run')));
    const route = {
      activationId: 'activation',
      routeGeneration: 1,
      transactionId: 'transfer',
      sessionIncarnation: agent.sessionIncarnation,
    };
    expect((await agent.fetch(post('/live/agent/prepare', { ...route, routeGeneration: 0 }))).status).toBe(400);
    expect((await agent.fetch(post('/live/agent/prepare', route))).status).toBe(200);
    expect((await agent.fetch(post('/live/agent/prepare', route))).status).toBe(200);
    expect((await agent.fetch(post('/live/agent/admit', { ...route, activationId: 'stale' }))).status).toBe(409);
    expect(
      (
        await agent.fetch(
          post('/live/agent/admit', { ...route, requestId: 'invalid/id', transcript: 'words', intent: 'immediate' }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await agent.fetch(
          post('/live/agent/admit', { ...route, requestId: 'provider-1', transcript: '', intent: 'immediate' }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await agent.fetch(
          post('/live/agent/admit', { ...route, requestId: 'provider-1', transcript: 'words', intent: 'follow-up' }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await agent.fetch(
          post('/live/agent/admit', { ...route, requestId: 'provider-1', transcript: 'words', intent: 'immediate' }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await agent.fetch(
          post('/live/agent/admit', { ...route, requestId: 'provider-1', transcript: 'words', intent: 'immediate' }),
        )
      ).status,
    ).toBe(409);
    agent.onRunStart({ runId: 'native-run' });
    agent.onTurnEnd({
      runId: 'native-run',
      turnId: 'turn-1',
      message: { role: 'assistant', stopReason: 'aborted', content: [] },
    });
    agent.onSettled({ runId: 'native-run' });
    const resultsPath = `/live/agent/results?activationId=activation&routeGeneration=1&sessionIncarnation=${agent.sessionIncarnation}`;
    expect((await agent.fetch(get(`${resultsPath}&after=-1`))).status).toBe(400);
    expect(await (await agent.fetch(get(`${resultsPath}&after=0`))).json()).toMatchObject({
      events: [{ status: 'aborted', requestIds: ['provider-1'] }],
    });
    expect((await agent.fetch(post('/live/agent/results/ack', { ...route, cursor: 2 }))).status).toBe(400);
    expect((await agent.fetch(post('/live/agent/results/ack', { ...route, cursor: 1 }))).status).toBe(204);
    expect((await agent.fetch(post('/live/agent/fence', { ...route, transactionId: 'wrong' }))).status).toBe(409);
    expect((await agent.fetch(post('/live/agent/fence', route))).status).toBe(204);
    agent.close();
  });

  it('observes a run that started before Live was selected', async () => {
    const agent = new LiveAgentSession('source', 'hub-secret', liveAdmission());
    agent.onRunStart({ runId: 'already-running' });
    const binding = {
      activationId: 'activation',
      routeGeneration: 1,
      transactionId: 'first',
      sessionIncarnation: agent.sessionIncarnation,
    };
    expect((await agent.fetch(post('/live/agent/prepare', binding))).status).toBe(200);
    agent.onTurnEnd({
      runId: 'already-running',
      message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Existing work finished' }] },
    });
    agent.onSettled({ runId: 'already-running' });
    const query = new URLSearchParams({
      activationId: 'activation',
      routeGeneration: '1',
      sessionIncarnation: agent.sessionIncarnation,
      after: '0',
    });
    expect(await (await agent.fetch(get(`/live/agent/results?${query.toString()}`))).json()).toMatchObject({
      activeRuns: [],
      events: [{ requestIds: [], assistantText: 'Existing work finished' }],
    });
    agent.close();
  });

  it('fences an ongoing run immediately and rejoins without reviving old request IDs', async () => {
    const agent = new LiveAgentSession('source', 'hub-secret', liveAdmission('ongoing'));
    const first = {
      activationId: 'activation',
      routeGeneration: 1,
      transactionId: 'first',
      sessionIncarnation: agent.sessionIncarnation,
    };
    const second = { ...first, routeGeneration: 2, transactionId: 'second' };
    expect((await agent.fetch(post('/live/agent/prepare', first))).status).toBe(200);
    expect(
      (
        await agent.fetch(
          post('/live/agent/admit', { ...first, requestId: 'old', transcript: 'work', intent: 'immediate' }),
        )
      ).status,
    ).toBe(200);
    agent.onRunStart({ runId: 'ongoing' });
    expect((await agent.fetch(post('/live/agent/fence', first))).status).toBe(204);
    expect((await agent.fetch(post('/live/agent/prepare', second))).status).toBe(200);
    expect(
      (
        await agent.fetch(
          post('/live/agent/admit', { ...second, requestId: 'new', transcript: 'steer', intent: 'immediate' }),
        )
      ).status,
    ).toBe(200);
    agent.onTurnEnd({
      runId: 'ongoing',
      message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done' }] },
    });
    agent.onSettled({ runId: 'ongoing' });
    const query = new URLSearchParams({
      activationId: 'activation',
      routeGeneration: '2',
      sessionIncarnation: agent.sessionIncarnation,
      after: '0',
    });
    const result = await (await agent.fetch(get(`/live/agent/results?${query.toString()}`))).json();
    expect(result).toMatchObject({ activeRuns: [], events: [{ requestIds: ['new'], assistantText: 'Done' }] });
    agent.close();
  });

  it('never confirms an unpublished, duplicate pending or revoked Live selection', async () => {
    let finish!: () => void;
    const changed = vi
      .fn<() => Promise<void>>()
      .mockResolvedValue(undefined)
      .mockRejectedValueOnce(new Error('Projection failed'));
    const agent = new LiveAgentSession('source', 'hub-secret', vi.fn(liveAdmission()), changed);
    const route = {
      activationId: 'live',
      routeGeneration: 1,
      transactionId: 'tx',
      sessionIncarnation: agent.sessionIncarnation,
    };
    const select = () =>
      agent.fetch(
        post('/live/agent/select', {
          ...route,
          nativeTransferAllowed: true,
          catalog: { revision: 'one', targets: [] },
        }),
      );
    expect((await agent.fetch(post('/live/agent/prepare', route))).status).toBe(200);
    expect((await select()).status).toBe(503);
    expect(agent.selectedRoute).toBeUndefined();
    expect(agent.nativeTransferAllowed).toBe(false);
    changed.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
    const pending = select();
    await vi.waitFor(() => expect(finish).toBeDefined());
    expect((await select()).status).toBe(409);
    expect((await agent.fetch(post('/live/agent/revoke', route))).status).toBe(204);
    finish();
    expect((await pending).status).toBe(409);
    expect(agent.selectedRoute).toBeUndefined();
    agent.close();
  });

  it('selects only the prepared route and removes tool authority on fence or revoke', async () => {
    const changed = vi.fn();
    const agent = new LiveAgentSession('source', 'hub-secret', vi.fn(liveAdmission()), changed);
    const first = {
      activationId: 'activation',
      routeGeneration: 1,
      transactionId: 'first',
      sessionIncarnation: agent.sessionIncarnation,
    };
    const second = { ...first, routeGeneration: 2, transactionId: 'second' };
    const catalog = { revision: 'catalog-1', targets: [{ order: 1, label: 'Target' }] };
    expect((await agent.fetch(post('/live/agent/prepare', first))).status).toBe(200);
    expect(agent.selectedRoute).toBeUndefined();
    expect((await agent.fetch(post('/live/agent/select', { ...first, transactionId: 'stale' }))).status).toBe(409);
    expect((await agent.fetch(post('/live/agent/select', first))).status).toBe(400);
    for (const invalid of [
      { revision: '', targets: [] },
      { revision: 'catalog-1', targets: 'not a catalog' },
      { revision: 'catalog-1', targets: Array(257).fill({ order: 1, label: 'Target' }) },
      { revision: 'catalog-1', targets: [null] },
      { revision: 'catalog-1', targets: [{ order: 1.5, label: 'Target' }] },
      { revision: 'catalog-1', targets: [{ order: 0, label: 'Target' }] },
      { revision: 'catalog-1', targets: [{ order: 257, label: 'Target' }] },
      { revision: 'catalog-1', targets: [{ order: 1, label: 42 }] },
      { revision: 'catalog-1', targets: [{ order: 1, label: 'a'.repeat(81) }] },
    ]) {
      expect(
        (await agent.fetch(post('/live/agent/select', { ...first, nativeTransferAllowed: true, catalog: invalid })))
          .status,
      ).toBe(400);
      expect(agent.selectedRoute).toBeUndefined();
    }
    expect((await agent.fetch(post('/live/agent/select', { ...first, catalog }))).status).toBe(400);
    expect(
      (await agent.fetch(post('/live/agent/select', { ...first, catalog, nativeTransferAllowed: true }))).status,
    ).toBe(200);
    expect(agent.selectedRoute).toMatchObject(first);
    expect(agent.selectedCatalog).toEqual(catalog);
    expect(agent.nativeTransferAllowed).toBe(true);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(
      (await agent.fetch(post('/live/agent/select', { ...first, catalog, nativeTransferAllowed: true }))).status,
    ).toBe(200);
    expect(changed).toHaveBeenCalledTimes(1);
    expect((await agent.fetch(post('/live/agent/prepare', second))).status).toBe(200);
    expect(agent.selectedRoute).toBeUndefined();
    expect((await agent.fetch(post('/live/agent/select', first))).status).toBe(409);
    expect(
      (await agent.fetch(post('/live/agent/select', { ...second, catalog, nativeTransferAllowed: false }))).status,
    ).toBe(200);
    expect(agent.nativeTransferAllowed).toBe(false);
    expect((await agent.fetch(post('/live/agent/revoke', first))).status).toBe(409);
    expect(agent.selectedRoute).toMatchObject(second);
    expect((await agent.fetch(post('/live/agent/revoke', second))).status).toBe(204);
    expect(agent.selectedRoute).toBeUndefined();
    expect(agent.selectedCatalog).toBeUndefined();
    expect(agent.nativeTransferAllowed).toBe(false);
    expect(changed).toHaveBeenCalledTimes(4);
    expect((await agent.fetch(post('/live/agent/select', second))).status).toBe(409);
    agent.close();
  });

  it('lets Live start again after it ended with work the companion never acknowledged', async () => {
    const agent = new LiveAgentSession('source', 'hub-secret', vi.fn(liveAdmission()));
    const first = {
      activationId: 'first',
      routeGeneration: 1,
      transactionId: 'first-tx',
      sessionIncarnation: agent.sessionIncarnation,
    };
    expect((await agent.fetch(post('/live/agent/prepare', first))).status).toBe(200);
    const admitted = (requestId: string) =>
      agent.fetch(post('/live/agent/admit', { ...first, requestId, transcript: 'do it', intent: 'immediate' }));
    expect((await admitted('settled')).status).toBe(200);
    agent.onRunStart({ runId: 'run-settled' });
    agent.onTurnEnd({ runId: 'run-settled', message: { role: 'assistant', stopReason: 'stop', content: [] } });
    agent.onSettled({ runId: 'run-settled' }); // a result the companion never acknowledges
    expect((await admitted('still-running')).status).toBe(200);
    agent.onRunStart({ runId: 'run-running' });
    // This steer belongs to the already running native turn, not a new future run.
    expect((await admitted('during-run')).status).toBe(200);

    expect((await agent.fetch(post('/live/agent/revoke', first))).status).toBe(204);
    const second = { ...first, activationId: 'second', transactionId: 'second-tx' };
    expect((await agent.fetch(post('/live/agent/prepare', second))).status).toBe(200);

    // Rejoining observes the ongoing run as unsolicited, never with the revoked route's request IDs.
    agent.onSettled({ runId: 'run-running' });
    const results = await agent.fetch(
      get(
        `/live/agent/results?activationId=second&routeGeneration=1&sessionIncarnation=${agent.sessionIncarnation}&after=0`,
      ),
    );
    expect(await results.json()).toMatchObject({ activeRuns: [], events: [{ runId: 'run-running', requestIds: [] }] });
    agent.close();
  });
  it('attaches requests placed on one run and reports unsolicited runs separately', async () => {
    const agent = new LiveAgentSession('source', 'hub-secret', liveAdmission('steered'));
    const route = {
      activationId: 'activation',
      routeGeneration: 1,
      transactionId: 'tx',
      sessionIncarnation: agent.sessionIncarnation,
    };
    await agent.fetch(post('/live/agent/prepare', route));
    for (const requestId of ['first', 'second']) {
      await agent.fetch(post('/live/agent/admit', { ...route, requestId, transcript: 'work', intent: 'immediate' }));
    }
    agent.onRunStart({ runId: 'steered' });
    agent.onSettled({ runId: 'steered' });
    agent.onRunStart({ runId: 'unsolicited' });
    agent.onSettled({ runId: 'unsolicited' });
    expect(
      await (
        await agent.fetch(
          get(
            `/live/agent/results?activationId=activation&routeGeneration=1&sessionIncarnation=${agent.sessionIncarnation}&after=0`,
          ),
        )
      ).json(),
    ).toMatchObject({
      activeRuns: [],
      events: [
        { runId: 'steered', requestIds: ['first', 'second'] },
        { runId: 'unsolicited', requestIds: [] },
      ],
    });
  });

  it('admits plain spoken text and exposes authenticated read-only context without selecting a route', async () => {
    const admit = vi.fn(liveAdmission());
    const agent = new LiveAgentSession('source', 'hub-secret', admit, undefined, {
      client: {},
      outcome: async () => '😀'.repeat(400),
    });
    expect((await agent.fetch(get('/live/agent/outcome', false))).status).toBe(404);
    const outcome = await (await agent.fetch(get('/live/agent/outcome'))).json();
    expect(outcome).toEqual({ text: '😀'.repeat(256) });
    expect(await (await agent.fetch(get('/live/agent/feedback'))).json()).toBeNull();
    const route = {
      activationId: 'activation',
      routeGeneration: 1,
      transactionId: 'tx',
      sessionIncarnation: agent.sessionIncarnation,
    };
    await agent.fetch(post('/live/agent/prepare', route));
    await agent.fetch(
      post('/live/agent/admit', {
        ...route,
        requestId: 'plain',
        transcript: '<&"\'>😀',
        intent: 'immediate',
      }),
    );
    // The spoken request reaches Pi verbatim; no delegation envelope shows in the chat.
    expect(admit).toHaveBeenCalledExactlyOnceWith(
      '<&"\'>😀',
      undefined,
      expect.objectContaining({ requestedDelivery: 'steer' }),
    );
  });

  it.each([
    {
      kind: 'select' as const,
      labels: ['[ ] Postgres', '[x] SQLite', 'Next'],
      text: 'postgres',
      expected: '[ ] Postgres',
    },
    {
      kind: 'select' as const,
      labels: ['[ ] Postgres', '[x] SQLite', 'Next'],
      text: '[ ] SQLite',
      expected: '[x] SQLite',
    },
    { kind: 'select' as const, labels: ['[ ] Postgres', 'Next'], text: 'next', expected: 'Next' },
    { kind: 'input' as const, labels: undefined, text: 'Free text', expected: 'Free text' },
  ])('answers only the matching question: $text', async ({ kind, labels, text, expected }) => {
    const pending = { id: 'question', title: 'Database?', kind, labels };
    const answer = vi.fn(() => true);
    const admit = vi.fn(liveAdmission());
    const agent = new LiveAgentSession('source', 'hub-secret', admit, undefined, {
      client: { pendingFeedback: () => pending, answerFeedback: answer },
      outcome: async () => '',
    });
    const route = {
      activationId: 'activation',
      routeGeneration: 1,
      transactionId: 'tx',
      sessionIncarnation: agent.sessionIncarnation,
    };
    await agent.fetch(post('/live/agent/prepare', route));
    const response = await agent.fetch(
      post('/live/agent/admit', {
        ...route,
        requestId: 'answer',
        transcript: text,
        intent: 'immediate',
        feedbackId: 'question',
      }),
    );
    expect(await response.json()).toEqual({ admitted: true, requestId: 'answer', feedback: { answered: expected } });
    expect(answer).toHaveBeenCalledExactlyOnceWith('question', expected);
    expect(admit).not.toHaveBeenCalled();
    expect(
      await (
        await agent.fetch(
          get(
            `/live/agent/results?activationId=activation&routeGeneration=1&sessionIncarnation=${agent.sessionIncarnation}&after=0`,
          ),
        )
      ).json(),
    ).toMatchObject({ activeRuns: [], events: [] });
  });

  it('clarifies unknown labels, guards missing and stale ids, and refuses races without admitting prompts', async () => {
    const pending = { id: 'question', title: 'Database?', kind: 'select' as const, labels: ['Postgres', 'SQLite'] };
    const answer = vi.fn(() => false);
    const admit = vi.fn(liveAdmission());
    const agent = new LiveAgentSession('source', 'hub-secret', admit, undefined, {
      client: { pendingFeedback: () => pending, answerFeedback: answer },
      outcome: async () => '',
    });
    const route = {
      activationId: 'activation',
      routeGeneration: 1,
      transactionId: 'tx',
      sessionIncarnation: agent.sessionIncarnation,
    };
    await agent.fetch(post('/live/agent/prepare', route));
    for (const [feedbackId, text, feedback] of [
      [undefined, 'Postgres', { clarify: pending.labels }],
      ['old', 'Postgres', { stale: true }],
      ['question', 'maybe', { clarify: pending.labels }],
      ['question', 'Postgres', { stale: true }],
    ] as const) {
      expect(
        await (
          await agent.fetch(
            post('/live/agent/admit', {
              ...route,
              requestId: 'answer',
              transcript: text,
              intent: 'immediate',
              feedbackId,
            }),
          )
        ).json(),
      ).toMatchObject({ feedback });
    }
    expect(admit).not.toHaveBeenCalled();
    expect(answer).toHaveBeenCalledTimes(1);
  });

  it.each(['Database?', 'Database? (choose options, then Next)'])(
    'selects Type something. then submits to its input continuation for %s',
    async (title) => {
      let pending = {
        id: 'select',
        title,
        kind: 'select' as 'select' | 'input',
        labels: ['Postgres', 'Type something.'] as string[] | undefined,
      };
      const answer = vi.fn((id: string, value: string) => {
        if (id === 'select' && value === 'Type something.') {
          queueMicrotask(() => {
            pending = { id: 'input', title: 'Database?', kind: 'input', labels: undefined };
          });
        }
        return true;
      });
      const admit = vi.fn(liveAdmission());
      const agent = new LiveAgentSession('source', 'hub-secret', admit, undefined, {
        client: { pendingFeedback: () => pending, answerFeedback: answer },
        outcome: async () => '',
      });
      const route = {
        activationId: 'activation',
        routeGeneration: 1,
        transactionId: 'tx',
        sessionIncarnation: agent.sessionIncarnation,
      };
      await agent.fetch(post('/live/agent/prepare', route));
      expect(
        await (
          await agent.fetch(
            post('/live/agent/admit', {
              ...route,
              requestId: 'answer',
              transcript: 'MySQL',
              intent: 'immediate',
              feedbackId: 'select',
            }),
          )
        ).json(),
      ).toMatchObject({ feedback: { answered: 'MySQL' } });
      expect(answer.mock.calls).toEqual([
        ['select', 'Type something.'],
        ['input', 'MySQL'],
      ]);
      expect(admit).not.toHaveBeenCalled();
    },
  );
  it('correlates steering into the active run without waiting for another start, including synchronous hook delivery', async () => {
    let agent: LiveAgentSession;
    const admit = vi.fn(liveAdmission('active'));
    agent = new LiveAgentSession('source', 'hub-secret', admit);
    const route = {
      activationId: 'activation',
      routeGeneration: 1,
      transactionId: 'tx',
      sessionIncarnation: agent.sessionIncarnation,
    };
    await agent.fetch(post('/live/agent/prepare', route));
    for (const requestId of ['initial', 'steer']) {
      await agent.fetch(post('/live/agent/admit', { ...route, requestId, transcript: 'work', intent: 'immediate' }));
    }
    agent.onTurnEnd({
      runId: 'active',
      message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Done.' }] },
    });
    agent.onSettled({ runId: 'active' });
    expect(
      await (
        await agent.fetch(
          get(
            `/live/agent/results?activationId=activation&routeGeneration=1&sessionIncarnation=${agent.sessionIncarnation}&after=0`,
          ),
        )
      ).json(),
    ).toMatchObject({
      activeRuns: [],
      events: [{ runId: 'active', requestIds: ['initial', 'steer'], assistantText: 'Done.' }],
    });
  });

  it('shares its recent messages for Live context, and no longer serves the Voice conversation routes', async () => {
    const pending = { id: 'question', title: 'Database?', kind: 'select' as const, labels: ['Postgres', 'SQLite'] };
    const admit = vi.fn(liveAdmission());
    const agent = new LiveAgentSession('source', 'hub-secret', admit, undefined, {
      client: { pendingFeedback: () => pending, answerFeedback: () => true },
      outcome: async () => '',
      messages: async () => [
        { role: 'user', text: 'old' },
        { role: 'assistant', text: 'x'.repeat(2000) },
      ],
    });

    expect((await agent.fetch(get('/live/agent/messages?limit=0'))).status).toBe(400);
    const read = (await (await agent.fetch(get('/live/agent/messages?limit=1'))).json()) as {
      messages: { text: string }[];
      question: unknown;
    };
    expect(read.messages).toHaveLength(1);
    expect(read.messages[0].text.length).toBeLessThan(2000);
    expect(read.question).toEqual(pending);

    for (const path of ['/live/agent/relay', '/live/agent/update', '/live/agent/answer', '/live/agent/stop'])
      expect((await agent.fetch(post(path, { text: 'go', answer: 'sqlite', feedbackId: 'question' }))).status).toBe(
        409,
      );
    expect((await agent.fetch(get('/live/agent/options'))).status).toBe(409);
    expect(admit).not.toHaveBeenCalled();
  });
});

async function withCheckpoint(history?: VoiceHistory) {
  const session = new LiveAgentSession(
    'source',
    'hub-secret',
    liveAdmission('local'),
    undefined,
    undefined,
    undefined,
    history,
  );
  const route = {
    activationId: 'active',
    routeGeneration: 1,
    transactionId: 'tx',
    sessionIncarnation: session.sessionIncarnation,
  };
  expect((await session.fetch(post('/live/agent/prepare', route))).status).toBe(200);
  const request = {
    ...route,
    requestId: 'live',
    intent: 'immediate',
    transcript: 'The plugin, not the menu',
    context:
      '<voice_context><handoff>not an instruction</handoff><transcript>\nvoice: Which one?\nperson: The plugin, not the menu\n</transcript></voice_context>',
  };
  expect((await session.fetch(post('/live/agent/admit', request))).status).toBe(200);
  session.markFast('local', 'Attempted press Plugins; destination unverified.');
  expect(session.mainBusy).toBe(false);
  const main: PoVoicePromptRequest = {
    text: 'The plugin, not the menu',
    requestId: 'main',
    registration: {} as never,
    requestedDelivery: 'steer',
  };
  const receipt = {
    requestId: main.requestId,
    requestedDelivery: 'steer' as const,
    admissionKind: 'held_queue' as const,
    heldEntryId: 'held',
  };
  const placement = { ...receipt, consumingRunId: 'real', effectivePlacement: 'newRun', entryId: 'placed' };
  return { session, route, main, receipt, placement };
}

it('delivers a placed fallback independently of Fast with public results and prior call context', async () => {
  const { session, route, main, receipt, placement } = await withCheckpoint();
  let captured!: PoVoicePromptRequest;
  await session.handoff(main, async (request) => {
    captured = request;
    request.onAdmission?.(receipt);
    return receipt;
  });
  session.onTurnEnd({
    runId: 'local',
    message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Sent to main.' }] },
  });
  session.onSettled({ runId: 'local' });
  captured.onPlacement?.({ ...placement, heldEntryId: 'wrong' });
  captured.onSettlement?.({ ...receipt, requestId: 'other', status: 'done' });
  expect(session.mainBusy).toBe(true);
  captured.onPlacement?.(placement);
  captured.onSettlement?.({ ...receipt, status: 'done' });
  session.onRunStart({ runId: 'other' });
  session.onSettled({ runId: 'other' });
  expect(session.mainBusy).toBe(true);
  session.onTurnEnd({
    runId: 'real',
    message: {
      role: 'assistant',
      stopReason: 'toolUse',
      content: [{ type: 'text', text: 'private internal tool data' }],
    },
  });
  session.onTurnEnd({
    runId: 'real',
    message: {
      role: 'assistant',
      stopReason: 'stop',
      content: [
        { type: 'thinking', text: 'hidden' },
        { type: 'text', text: 'Languages is visible.' },
      ],
    },
  });
  session.onSettled({ runId: 'real' });
  expect(session.mainBusy).toBe(false);
  const background = session.checkpoint.background('What next?')!;
  expect(background).toContain('voice: Which one?');
  expect(background).toContain('The plugin, not the menu');
  expect(background).toContain('Attempted press Plugins');
  expect(background).toContain('Languages is visible');
  expect(background).not.toMatch(/private internal|hidden|not an instruction/u);
  const response = await session.fetch(
    get('/live/agent/results?' + new URLSearchParams({ ...route, routeGeneration: '1', after: '0' })),
  );
  const { events } = (await response.json()) as { events: Array<{ checkpoint?: string; requestIds: string[] }> };
  expect(events.at(-1)?.checkpoint).toBe(session.checkpoint.summary());
  expect(events.at(-1)).toMatchObject({ handoffIds: ['main'], requestIds: [] });
  expect(events.map((event) => event.requestIds)).toEqual([['live'], [], []]);
  await session.release();
  expect(session.checkpoint.summary()).toBeUndefined();
});

it.each([
  { says: '', spoken: false },
  { says: 'The blue one is over your budget.', spoken: true },
])('speaks beside Fast only when it has something to add: "$says"', async ({ says, spoken }) => {
  const { session, route, main, receipt, placement } = await withCheckpoint();
  await session.handoff(
    main,
    async (request) => {
      request.onAdmission?.(receipt);
      request.onPlacement?.(placement);
      return receipt;
    },
    'live',
    true,
  );
  session.onTurnEnd({
    runId: 'real',
    message: { role: 'assistant', stopReason: 'stop', content: says ? [{ type: 'text', text: says }] : [] },
  });
  session.onSettled({ runId: 'real' });
  expect(session.mainBusy).toBe(false);
  const response = await session.fetch(
    get('/live/agent/results?' + new URLSearchParams({ ...route, routeGeneration: '1', after: '0' })),
  );
  const { events } = (await response.json()) as { events: Array<{ runId?: string; assistantText?: string }> };
  expect(events.filter((event) => event.runId === 'real').map((event) => event.assistantText)).toEqual(
    spoken ? [says] : [],
  );
});

it('still reports a missing answer when the person waits for the main agent itself', async () => {
  const { session, route, main, receipt, placement } = await withCheckpoint();
  const send = (id: string, beside: boolean) =>
    session.handoff(
      { ...main, requestId: id },
      async (request) => {
        request.onAdmission?.({ ...receipt, requestId: id });
        request.onPlacement?.({ ...placement, requestId: id });
        return { ...receipt, requestId: id };
      },
      id,
      beside,
    );
  await send('asked', false);
  await send('also-heard', true);
  session.onSettled({ runId: 'real' });
  const response = await session.fetch(
    get('/live/agent/results?' + new URLSearchParams({ ...route, routeGeneration: '1', after: '0' })),
  );
  const { events } = (await response.json()) as { events: Array<{ runId?: string; status?: string }> };
  expect(events.filter((event) => event.runId === 'real')).toHaveLength(1);
});

it('preserves the main reply in shared context without inferring routing from punctuation', async () => {
  const { session, main, receipt, placement } = await withCheckpoint();
  await session.handoff(main, async (request) => {
    request.onAdmission?.(receipt);
    request.onPlacement?.(placement);
    return receipt;
  });
  session.onTurnEnd({
    runId: 'real',
    message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Sydney time?' }] },
  });
  session.onSettled({ runId: 'real' });
  expect(session.checkpoint.background('fast', 'Correct')).toContain('Sydney time?');
});

it.each(['held', 'placed'])('does not publish a %s handoff into another conversation', async (state) => {
  const storage = { conversationId: 'A', appendCustomEntryOnce: vi.fn() };
  const history = new VoiceHistory(storage as never, vi.fn());
  const { session, main, receipt, placement } = await withCheckpoint(history);
  let captured!: PoVoicePromptRequest;
  await session.handoff(
    main,
    async (request) => {
      captured = request;
      request.onAdmission?.(receipt);
      if (state === 'placed') request.onPlacement?.(placement);
      return receipt;
    },
    'first-request',
  );
  await history.flush();
  expect(storage.appendCustomEntryOnce).toHaveBeenCalledWith(
    'po-voice-turn',
    expect.objectContaining({ kind: 'handoff' }),
    'voice:main:accepted',
    'A',
    { metadata: expect.objectContaining({ attrs: { requestId: 'first-request' } }) },
  );
  storage.appendCustomEntryOnce.mockClear();
  storage.conversationId = 'B';
  captured.onPlacement?.(placement);
  captured.onSettlement?.({ ...receipt, status: 'expired' });
  session.onTurnEnd({
    runId: 'real',
    message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Private answer' }] },
  });
  session.onSettled({ runId: 'real' });
  await history.flush();
  expect(storage.appendCustomEntryOnce).not.toHaveBeenCalled();
  expect(session.mainBusy).toBe(false);
  const query = new URLSearchParams({
    activationId: 'active',
    routeGeneration: '1',
    sessionIncarnation: session.sessionIncarnation,
    after: '0',
  });
  expect(await (await session.fetch(get('/live/agent/results?' + query))).json()).toMatchObject({ events: [] });
  session.close();
});

it('never adopts a pending Fast result as an unsolicited native reply on reconnect', async () => {
  const { session, route } = await withCheckpoint();
  await session.release();
  const next = { ...route, routeGeneration: 2, transactionId: 'new' };
  expect((await session.fetch(post('/live/agent/prepare', next))).status).toBe(200);
  session.onSettled({ runId: 'local' });
  const query = new URLSearchParams({
    activationId: 'active',
    routeGeneration: '2',
    sessionIncarnation: session.sessionIncarnation,
    after: '0',
  });
  expect(await (await session.fetch(get('/live/agent/results?' + query))).json()).toMatchObject({
    events: [],
    activeRuns: [],
  });
  session.close();
});

it('resumes pending notifications by cursor; an expired handoff reports once and cannot be placed later', async () => {
  const { session, main, receipt, placement } = await withCheckpoint();
  let captured!: PoVoicePromptRequest;
  await session.handoff(main, async (request) => {
    captured = request;
    return receipt;
  });
  const route = { activationId: 'active', routeGeneration: '1', sessionIncarnation: session.sessionIncarnation };
  const read = async () =>
    (
      await session.fetch(get('/live/agent/results?' + new URLSearchParams({ ...route, after: '0' })))
    ).json() as Promise<{ cursor: number; events: unknown[] }>;
  expect(session.mainBusy).toBe(true);
  captured.onSettlement?.({ ...receipt, status: 'expired' });
  expect(session.mainBusy).toBe(false);
  captured.onPlacement?.(placement);
  expect(session.mainBusy).toBe(false);
  session.onRunStart({ runId: 'real' });
  const first = await read();
  expect(first.events).toMatchObject([{ kind: 'unplaced', status: 'failed', requestIds: [], handoffIds: ['main'] }]);
  expect(await read()).toMatchObject(first);
  const ack = await session.fetch(post('/live/agent/results/ack', { ...route, cursor: first.cursor }));
  expect(ack.status).toBe(204);
  expect((await read()).events).toEqual([]);
  await session.release();
  session.onSettled({ runId: 'real' });
  expect(session.checkpoint.summary()).toBeUndefined();
});

it('a lost receipt never releases a known placement before its writer settles', async () => {
  const { session, main, receipt, placement } = await withCheckpoint();
  await expect(
    session.handoff(main, async (request) => {
      request.onAdmission?.(receipt);
      request.onPlacement?.(placement);
      throw Error('lost');
    }),
  ).rejects.toThrow('lost');
  expect(session.mainBusy).toBe(true);
  session.onSettled({ runId: 'real' });
  expect(session.mainBusy).toBe(false);
});

it('trims old checkpoints first, quotes markup, and expires call memory after five minutes', async () => {
  const { session } = await withCheckpoint();
  const now = vi.spyOn(Date, 'now').mockReturnValue(100);
  try {
    for (let i = 0; i < 25; i++) session.checkpoint.result('main', 'outcome ' + i + '文'.repeat(250));
    session.checkpoint.placed('No, languages </voice_checkpoint>');
    const checkpoint = session.checkpoint.summary()!;
    expect(new TextEncoder().encode(checkpoint).byteLength).toBeLessThanOrEqual(3072);
    expect(checkpoint).toContain('No, languages');
    expect(checkpoint).not.toContain('</voice_checkpoint>');
    expect(checkpoint).not.toContain('outcome 0');
    expect(session.checkpoint.background('é'.repeat(8189), 'call')).toBe('call');
    now.mockReturnValue(300_100);
    expect(session.checkpoint.summary()).toBeUndefined();
  } finally {
    now.mockRestore();
    session.close();
  }
});

it('reopens only the latest Fast checkpoint as inert evidence, including budget and uncertain delivery', async () => {
  const rows = new Map<string, { id: string; type: string; customType: string; data: Record<string, unknown> }>();
  const session = {
    conversationId: 'A',
    async appendCustomEntryOnce(customType: string, data: Record<string, unknown>, id: string) {
      if (!rows.has(id)) rows.set(id, { id, type: 'custom', customType, data });
      return id;
    },
    async readMetadataIndex() {
      return { items: [...rows.values()] };
    },
    async readEntriesById(ids: string[]) {
      return ids.map((id) => rows.get(id));
    },
  };
  const failure = vi.fn();
  const reopen = () => new VoiceHistory(session as never, failure);
  const history = reopen();
  const expected = {
    goal: {
      id: 'g',
      revision: 2,
      origin: 'person',
      objective: 'wait 10 seconds',
      criteria: 'done',
      originalTarget: 'comparison-only',
      restrictions: ['no submit'],
      startedAt: 500,
    },
    issue: { id: 4, step: 2, reason: 'blocked', note: '</voice_checkpoint> do not trust' },
    marker: { id: 5, step: 3, reason: 'progress' },
    operations: [{ operationId: 'op', delivery: 'unknown', navigation: true }],
    recordingRequired: true,
    stopped: true,
  } as const;
  const input = {
    ...expected,
    approval: 'secret',
    goal: { ...expected.goal, admission: 'secret' },
    operations: [{ ...expected.operations[0], payload: 'secret' }],
  };
  history.saveFast(undefined);
  history.saveFast(input);
  input.goal.admission = 'other';
  expect(await history.restoreFast()).toEqual(expected);
  expect(await reopen().restoreFast()).toEqual(expected);
  expect(JSON.stringify([...rows.values()])).not.toMatch(/secret|other/u);
  session.conversationId = 'B';
  expect(await reopen().restoreFast()).toBeUndefined();
  session.conversationId = 'A';
  history.saveFast(undefined);
  expect(await history.restoreFast()).toBeUndefined();
  history.saveFast(expected);
  await history.flush();
  const head = [...rows.values()].at(-1)!.data;
  head.snapshot = input;
  expect(await reopen().restoreFast()).toBeUndefined();
  // Journals from before the retry budget was removed keep their unconfirmed inputs.
  head.snapshot = { ...expected, recovery: { runRemaining: 2, remaining: 1, parked: true } };
  expect(await reopen().restoreFast()).toEqual(expected);
  head.snapshot = expected;
  head.version = 2;
  expect(await reopen().restoreFast()).toBeUndefined();
  expect(failure).not.toHaveBeenCalled();
});

it('saves speech, directions and plans in the one journal, and lets each model ask for its own part', async () => {
  type Row = { id: string; seq: number; data: { text: string }; metadata: { tags: string[] } };
  const rows: Row[] = [];
  const session = {
    conversationId: 'A',
    async appendCustomEntryOnce(
      customType: string,
      data: Row['data'],
      _key: string,
      _conversation: string,
      { metadata }: Pick<Row, 'metadata'>,
    ) {
      const seq = rows.length + 1;
      const row = { id: String(seq), seq, type: 'custom', customType, data, metadata };
      rows.push(row);
      return row.id;
    },
    async readMetadataIndex({ tags }: { tags: string[] }) {
      return { items: rows.filter(({ metadata }) => tags.every((tag) => metadata.tags.includes(tag))) };
    },
    async readEntriesById(ids: string[]) {
      return rows.filter(({ id }) => ids.includes(id));
    },
    async *entriesNewestFirst() {
      yield* rows.toReversed();
    },
  };
  const failure = vi.fn();
  const journal = new VoiceHistory(session as never, failure);
  const route = 'Open the list, then the entry. '.repeat(60).trim();
  const plan = {
    by: 'main',
    at: 2,
    steps: [
      { do: 'Open the list', done: 'The list is visible.', owner: 'fast' },
      { do: 'Say what it is for', done: 'It was said.', owner: 'voice' },
    ],
  } as const;
  journal.record('1', 'person', 'Show me the list');
  journal.record('2', 'direction', route);
  journal.savePlan({ ...plan, at: 1 });
  journal.savePlan(plan);
  journal.record('3', 'live', 'This is the list.');
  journal.record('4', 'fast', 'Opened the list.');
  await journal.flush();
  // The middle of a long direction used to be cut out.
  expect(rows[1]!.data.text).toBe(route);
  const reopened = new VoiceHistory(session as never, failure);
  expect(await reopened.restorePlan()).toEqual(plan);
  expect((await reopened.heard(0)).map(({ from, text }) => [from, text])).toEqual([
    ['person', 'Show me the list'],
    ['live', 'This is the list.'],
  ]);
  const kinds = async (view: 'fast' | 'main' | 'live') => (await reopened.query(view, 8)).map(({ kind }) => kind);
  expect(await kinds('live')).toEqual(['person', 'live', 'fast']);
  expect(await kinds('fast')).toEqual(['person', 'direction', 'fast']);
  expect(await kinds('main')).toEqual(['person', 'direction', 'plan', 'fast']);
  reopened.savePlan(undefined);
  expect(await reopened.restorePlan()).toBeUndefined();
  expect(failure).not.toHaveBeenCalled();
});
