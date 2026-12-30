import { describe, expect, it } from 'vitest';

import {
  appendUserPrompt,
  initialSessionState,
  prependHistory,
  reduceSession,
  type TimelineEntry,
} from '../../src/web/lib/sessionModel';
import {
  resolveGroupedResponseRows,
  responseTurns,
  stableTranscriptRowKey,
  transcriptTurns,
} from '../../src/web/lib/transcriptTurns';
import {
  applyProtocolTranscript,
  applySessionFrame,
  resetSessionStores,
  sessionStoreFor,
} from '../../src/web/stores/sessionStore';

const assistant = (id: string, turnId?: string): TimelineEntry => ({
  kind: 'assistant',
  id,
  text: id,
  thinking: '',
  streaming: false,
  ...(turnId ? { turnId } : {}),
});
const tool = (id: string, turnId?: string): TimelineEntry => ({
  kind: 'tool',
  id,
  toolCallId: `${id}-call`,
  name: 'read',
  args: {},
  argSummary: '',
  result: null,
  output: '',
  running: false,
  isError: false,
  ...(turnId ? { turnId } : {}),
});
const message = (id: string, role: string, content: unknown, turnId?: string, toolCallId?: string) => ({
  type: 'entry_appended',
  entry: { type: 'message', id, message: { role, content, toolCallId }, ...(turnId ? { turnId } : {}) },
});
const marker = (runId: string, entryIds?: string[]) => ({
  type: 'entry_appended',
  entry: { type: 'custom', customType: 'po.agent-settled', data: { runId, entryIds } },
});

describe('resolveGroupedResponseRows', () => {
  const fold = (entry: { kind: string }) =>
    entry.kind === 'hidden' ? 'skip' : entry.kind === 'tool' ? 'activity' : 'entry';

  it.each(['prose', 'prompt', 'intercom', 'error', 'summary'])('stops at visible %s, not transport seams', (kind) => {
    const rows = resolveGroupedResponseRows(
      [
        { id: 'a', kind: 'tool', activityGroupId: 'span' },
        { id: 'hidden', kind: 'hidden' },
        { id: 'b', kind: 'tool', activityGroupId: 'another-span' },
        { id: 'live', kind: 'tool' },
        { id: 'c', kind: 'tool', activityGroupId: 'span' },
        { id: 'boundary', kind },
        { id: 'd', kind: 'tool', activityGroupId: 'span' },
      ],
      fold,
    );
    expect(
      rows.map((row) => (row.kind === 'activity' ? [row.key, ...row.items.map((item) => item.id)] : row.entry.id)),
    ).toEqual([['activity:span', 'a', 'b', 'live', 'c'], 'boundary', ['activity:d', 'd']]);
  });

  it('preserves a mounted member key on prepend and live refresh', () => {
    const live = { id: 'live', kind: 'tool' };
    const [row] = resolveGroupedResponseRows([live], fold);
    if (row?.kind !== 'activity') throw new Error('Expected activity');
    const priorKeys = new Map([[live.id, row.key]]);
    const older = { id: 'older', kind: 'tool', activityGroupId: 'older-span' };
    const refreshed = { ...live, activityGroupId: 'new-span' };
    expect(resolveGroupedResponseRows([older, refreshed], fold, priorKeys)).toMatchObject([
      { kind: 'activity', key: row.key, items: [older, refreshed] },
    ]);
  });
});
describe('transcriptTurns', () => {
  it('keeps unknown and legacy history ordinary, even beside a settled marker', () => {
    const entries = [assistant('a'), { kind: 'settled', id: 'settled:run', tools: 0 } as const];
    expect(transcriptTurns(entries)).toEqual(entries.map((entry) => ({ kind: 'entry', entry })));
    expect(transcriptTurns([])).toEqual([]);
    const onlyMarker = { kind: 'settled', id: 'settled:run', tools: 0, entryIds: ['not-visible'] } as const;
    expect(transcriptTurns([onlyMarker])).toEqual([{ kind: 'entry', entry: onlyMarker }]);
  });

  it('folds exact journal members into one turn including steering and intermediate messages', () => {
    const frames = [
      message('u', 'user', 'start'),
      message(
        'a',
        'assistant',
        [
          { type: 'text', text: 'working' },
          { type: 'toolCall', id: 'call', name: 'read', arguments: {} },
        ],
        'run',
      ),
      message('r', 'toolResult', [{ type: 'text', text: 'result' }], undefined, 'call'),
      message('steer', 'user', 'instead do this'),
      message('a2', 'assistant', 'done', 'run'),
      marker('run', ['u', 'a', 'r', 'steer', 'a2']),
    ];
    const state = frames.reduce((state, frame) => reduceSession(state, frame), initialSessionState);
    const rows = transcriptTurns(state.entries);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'turn', id: 'turn:run', settled: true });
    expect(rows[0]?.kind === 'turn' && rows[0].entries.map((entry) => entry.kind)).toEqual([
      'user',
      'assistant',
      'tool',
      'user',
      'assistant',
      'settled',
    ]);
  });

  it('does not reassign background output to the newest turn', () => {
    const background: TimelineEntry = { kind: 'notice', id: 'background', text: 'old task ended', tone: 'info' };
    const rows = transcriptTurns([assistant('a', 'one'), background, assistant('b', 'two')]);
    expect(rows.map((row) => (row.kind === 'turn' ? row.id : row.entry.id))).toEqual([
      'turn:one',
      'background',
      'turn:two',
    ]);
    expect(rows[1]).toEqual({ kind: 'entry', entry: background });
  });

  it('keeps a live key when its verified run settles and replays', () => {
    const state = reduceSession(initialSessionState, message('a', 'assistant', 'hello', 'run'));
    const live = transcriptTurns(state.entries)[0];
    const done = reduceSession(state, marker('run', ['a']));
    const replayed = reduceSession(done, marker('run', ['a']));
    expect(live).toMatchObject({ id: 'turn:run', settled: false });
    expect(transcriptTurns(replayed.entries)[0]).toMatchObject({ id: 'turn:run', settled: true });
    expect(replayed.entries).toHaveLength(2);
  });

  it('groups only verified visible members and keeps the same key as more history loads', () => {
    const state = reduceSession(
      reduceSession(initialSessionState, message('a', 'assistant', 'done', 'run')),
      marker('run', ['u', 'a']),
    );
    const partial = transcriptTurns(state.entries)[0];
    expect(partial).toMatchObject({ id: 'turn:run', settled: true });
    expect(partial?.kind === 'turn' && partial.entries).toHaveLength(2);
    const paged = prependHistory(state, [message('u', 'user', 'start')], 1);
    const loaded = transcriptTurns(paged.entries)[0];
    expect(loaded).toMatchObject({ id: 'turn:run', settled: true });
    expect(loaded?.kind === 'turn' && loaded.entries).toHaveLength(3);
  });

  it('refuses conflicting explicit ownership rather than moving an entry across turns', () => {
    const entries = [assistant('a', 'one'), { kind: 'settled', id: 'settled:two', tools: 0, entryIds: ['a'] } as const];
    expect(transcriptTurns(entries).every((row) => row.kind === 'entry')).toBe(true);
  });

  it('accepts verified live ownership after an unannotated history copy without duplicating it', () => {
    const history = reduceSession(initialSessionState, message('a', 'assistant', 'hello'));
    const live = reduceSession(history, message('a', 'assistant', 'hello', 'run'));
    expect(live.entries).toHaveLength(1);
    expect(live.restoredIds).toEqual(['a']);
    expect(transcriptTurns(live.entries)[0]).toMatchObject({ id: 'turn:run', settled: false });
  });

  it('retains verified ownership when the journal arrives before its protocol item', () => {
    resetSessionStores();
    applyProtocolTranscript('early', [], true);
    applySessionFrame('early', message('a', 'assistant', 'hello', 'run'));
    applyProtocolTranscript('early', [assistant('a')], true);
    expect(transcriptTurns(sessionStoreFor('early').state.entries)[0]).toMatchObject({
      id: 'turn:run',
      settled: false,
    });
    resetSessionStores();
  });

  it('preserves canonical associations across optimistic reconciliation and snapshot replacement', () => {
    resetSessionStores();
    const sessionId = 'turn-test';
    sessionStoreFor(sessionId).setState((state) => appendUserPrompt(state, 'start'));
    applyProtocolTranscript(sessionId, [{ kind: 'user', id: 'canonical', text: 'start' }, assistant('a')], false);
    applySessionFrame(sessionId, message('a', 'assistant', 'hello', 'run'));
    applySessionFrame(sessionId, marker('run', ['canonical', 'a']));
    applyProtocolTranscript(sessionId, [{ kind: 'user', id: 'canonical', text: 'start' }, assistant('a')], false);
    const rows = transcriptTurns(sessionStoreFor(sessionId).state.entries);
    expect(rows[0]).toMatchObject({ id: 'turn:run', settled: true });
    expect(rows[0]?.kind === 'turn' && rows[0].entries[0]).toMatchObject({ id: 'u1', sourceEntryId: 'canonical' });
    resetSessionStores();
  });
  it('preserves interleaved unrelated rows in presentation without attributing their outputs', () => {
    const notice: TimelineEntry = { kind: 'notice', id: 'outside', text: 'Background message', tone: 'info' };
    const entries = [assistant('a', 'run'), notice, tool('outside-tool'), assistant('b', 'run')];
    const rows = transcriptTurns(entries);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind === 'turn' && rows[0].sequence).toEqual(entries);
    expect(rows[0]?.kind === 'turn' && rows[0].entries.map((entry) => entry.id)).toEqual(['a', 'b']);
  });

  it('keeps overlapping turn spans ordinary instead of reordering their messages', () => {
    const entries = [assistant('a', 'one'), assistant('b', 'two'), assistant('c', 'one'), assistant('d', 'two')];
    expect(transcriptTurns(entries)).toEqual(entries.map((entry) => ({ kind: 'entry', entry })));
  });
});

describe('responseTurns', () => {
  const user = (id: string, turnId?: string): TimelineEntry => ({
    kind: 'user',
    id,
    text: id,
    ...(turnId ? { turnId } : {}),
  });

  it('folds history reloaded mid-run into the live turn and splits at prompts', () => {
    // Reloaded rows carry no turn id; only what arrived after the reload is verified.
    const entries = [
      user('p1'),
      assistant('old'),
      assistant('live', 'run'),
      assistant('draft'),
      user('p2'),
      assistant('x'),
    ];
    const rows = responseTurns(transcriptTurns(entries), true);
    expect(rows.map((row) => (row.kind === 'turn' ? row.sequence.map((e) => e.id) : row.entry.id))).toEqual([
      'p1',
      ['old', 'live', 'draft'],
      'p2',
      ['x'],
    ]);
    expect(rows[1]?.kind === 'turn' && rows[1].entries.map((e) => e.id)).toEqual(['live']);
    expect(rows[3]?.kind === 'turn' && rows[3].settled).toBe(false);
    expect(responseTurns(transcriptTurns(entries), false).at(-1)).toMatchObject({ settled: true });
  });

  it('keeps two verified runs apart and leaves a lone notice ordinary', () => {
    const notice: TimelineEntry = { kind: 'notice', id: 'n', text: 'n', tone: 'info' };
    const first = assistant('a', 'one');
    const second = assistant('b', 'two');
    const rows = responseTurns(transcriptTurns([notice, first, second]), false);
    expect(rows).toEqual([
      { kind: 'turn', id: 'response:n', entries: [first], sequence: [notice, first], settled: false },
      { kind: 'turn', id: 'turn:two', entries: [second], sequence: [second], settled: false },
    ]);
    expect(responseTurns(transcriptTurns([user('p'), notice]), false)).toEqual(
      [user('p'), notice].map((entry) => ({ kind: 'entry', entry })),
    );
  });

  it('keeps a notice between assistant messages in the response sequence', () => {
    const notice: TimelineEntry = { kind: 'notice', id: 'n', text: '[fallback] switched', tone: 'info' };
    const prompt = user('p');
    const first = assistant('a', 'run');
    const second = assistant('b', 'run');
    const entries = [prompt, first, notice, second];
    expect(responseTurns(transcriptTurns(entries), true)).toEqual([
      { kind: 'entry', entry: prompt },
      { kind: 'turn', id: 'turn:run', entries: [first, second], sequence: [first, notice, second], settled: false },
    ]);
  });

  it('keeps tool calls in one response when a status notice arrives between them', () => {
    const first = tool('first', 'run');
    const notice: TimelineEntry = { kind: 'notice', id: 'n', text: 'Rate limit warning', tone: 'info' };
    const second = tool('second', 'run');
    const sequence = [first, notice, second];
    expect(responseTurns(transcriptTurns(sequence), true)).toEqual([
      { kind: 'turn', id: 'turn:run', entries: [first, second], sequence, settled: false },
    ]);
  });

  it('keeps an in-flight steer inside the live response, and splits on it once the run is over', () => {
    const prompt = user('p');
    const first = tool('first', 'run');
    const steer: TimelineEntry = { kind: 'user', id: 'steer:s1', text: 'look here', pending: true };
    expect(responseTurns(transcriptTurns([prompt, first, steer]), true)).toEqual([
      { kind: 'entry', entry: prompt },
      { kind: 'turn', id: 'turn:run', entries: [first], sequence: [first, steer], settled: false },
    ]);
    expect(responseTurns(transcriptTurns([prompt, first, steer]), false).at(-1)).toEqual({
      kind: 'entry',
      entry: steer,
    });
  });
});

describe('settings switch rows in responses', () => {
  const change = (id: string): TimelineEntry => ({
    kind: 'switch',
    id: `switch:${id}`,
    switchId: id,
    from: { mode: [] },
    to: { mode: ['plan'] },
  });
  const user = (id: string): TimelineEntry => ({ kind: 'user', id, text: id });

  it('keeps a switch between turns, after the earlier reply', () => {
    const rows = responseTurns(
      transcriptTurns([user('p'), assistant('a'), change('s'), user('q'), assistant('b')]),
      false,
    );
    expect(rows.map((row) => (row.kind === 'entry' ? row.entry.id : row.sequence.map((entry) => entry.id)))).toEqual([
      'p',
      ['a'],
      'switch:s',
      'q',
      ['b'],
    ]);
  });

  it('splits a response around a mid-turn switch instead of swallowing it', () => {
    const rows = responseTurns(
      transcriptTurns([user('p'), assistant('a'), change('s'), tool('t'), assistant('b')]),
      true,
    );
    expect(rows.map((row) => (row.kind === 'entry' ? row.entry.id : row.sequence.map((entry) => entry.id)))).toEqual([
      'p',
      ['a'],
      'switch:s',
      ['t', 'b'],
    ]);
  });
});

describe('initiative rows in turns', () => {
  const initiative = (
    id: string,
    slot: 'reminder' | 'routine' | 'self',
    extra: Partial<Pick<TimelineEntry, 'turnId' | 'timestamp' | 'sourceEntryId'>> & { thought?: string } = {},
  ): TimelineEntry => ({
    kind: 'initiative',
    id,
    sourceEntryId: id,
    slot,
    thought: 'Checking in.',
    ...extra,
  });

  it('associates an initiative with its verified turn and keeps it grouped even before assistant output', () => {
    const init = initiative('w1', 'routine', { turnId: 't1', timestamp: 100 });
    const rows = responseTurns(transcriptTurns([init]), true);
    expect(rows).toEqual([{ kind: 'turn', id: 'turn:t1', entries: [init], sequence: [init], settled: false }]);
    expect(stableTranscriptRowKey(rows[0]!)).toBe('turn:t1');
  });

  it('starts a new verified turn for a proactive initiative after a prior settled turn', () => {
    const prompt: TimelineEntry = { kind: 'user', id: 'u1', text: 'hi', turnId: 't1' };
    const firstReply = assistant('a1', 't1');
    const settled1: TimelineEntry = {
      kind: 'settled',
      id: 'settled:t1',
      tools: 0,
      turnId: 't1',
      entryIds: ['u1', 'a1'],
    };
    const init = initiative('w2', 'self', { turnId: 't2', timestamp: 200 });
    const secondReply = assistant('a2', 't2');
    const settled2: TimelineEntry = {
      kind: 'settled',
      id: 'settled:t2',
      tools: 0,
      turnId: 't2',
      entryIds: ['w2', 'a2'],
    };

    const rows = responseTurns(transcriptTurns([prompt, firstReply, settled1, init, secondReply, settled2]), false);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ kind: 'turn', id: 'turn:t1', settled: true });
    expect(rows[1]).toMatchObject({
      kind: 'turn',
      id: 'turn:t2',
      settled: true,
      sequence: [init, secondReply, settled2],
    });
  });

  it('keeps unverified initiative-only responses grouped and uses the initiative as fallback row key', () => {
    const init = initiative('w1', 'reminder');
    const notice: TimelineEntry = { kind: 'notice', id: 'n1', text: 'note', tone: 'info' };
    const rows = responseTurns(transcriptTurns([notice, init]), false);
    expect(rows).toEqual([{ kind: 'turn', id: 'response:n1', entries: [], sequence: [notice, init], settled: true }]);
    expect(stableTranscriptRowKey(rows[0]!)).toBe('response:w1');

    const withAssistant = responseTurns(transcriptTurns([init, assistant('a1')]), false);
    expect(stableTranscriptRowKey(withAssistant[0]!)).toBe('response:a1');
  });
});
