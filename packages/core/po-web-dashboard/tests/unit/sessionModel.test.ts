import { describe, expect, it } from 'vitest';

import {
  appendQueued,
  appendUserPrompt,
  clearDialog,
  foldDurableWindow,
  imagesFromContent,
  initialSessionState,
  parseCompletedSwitchEntry,
  prependHistory,
  reduceSession,
  REWIND_ATTACHMENTS_NOTICE,
  shouldShowNoticeAuthCta,
  type AssistantEntry,
  type SessionState,
  type ToolEntry,
  summariseArgs,
  textFromContent,
} from '../../src/web/lib/sessionModel';
import { stableEntryKey } from '../../src/web/lib/transcriptTurns';

const fold = (frames: Array<Record<string, unknown>>, from: SessionState = initialSessionState): SessionState =>
  frames.reduce((carried, frame) => reduceSession(carried, frame), from);

const assistant = (state: SessionState): AssistantEntry =>
  state.entries.find((entry) => entry.kind === 'assistant') as AssistantEntry;

const tool = (state: SessionState): ToolEntry => state.entries.find((entry) => entry.kind === 'tool') as ToolEntry;

describe('textFromContent', () => {
  it('joins text blocks and ignores everything else', () => {
    expect(textFromContent([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }])).toBe('ab');
  });

  it('passes a bare string through and tolerates junk', () => {
    expect(textFromContent('plain')).toBe('plain');
    expect(textFromContent(undefined)).toBe('');
    expect(textFromContent(42)).toBe('');
  });
});

describe('imagesFromContent', () => {
  it('keeps only complete image blocks with a supported MIME type', () => {
    expect(
      imagesFromContent([
        { type: 'image', data: 'cG5n', mimeType: 'image/png' },
        { type: 'image', data: 'c3Zn', mimeType: 'image/svg+xml' },
        { type: 'image', data: '', mimeType: 'image/jpeg' },
        { type: 'text', text: 'ignored' },
      ]),
    ).toEqual([{ data: 'cG5n', mimeType: 'image/png' }]);
  });

  it('keeps an image sent by reference, without data until its entry is read', () => {
    expect(
      imagesFromContent([
        { type: 'image', mimeType: 'image/png', ref: { entryId: '7:1', part: 1 } },
        { type: 'image', mimeType: 'image/png', ref: { entryId: 7, part: 1 } },
        { type: 'image', mimeType: 'image/svg+xml', ref: { entryId: '7', part: 0 } },
      ]),
    ).toEqual([{ mimeType: 'image/png', ref: { entryId: '7:1', part: 1 } }]);
  });
});

describe('summariseArgs', () => {
  it('prefers the argument a reader would recognise', () => {
    expect(summariseArgs({ command: 'ls -la', timeout: 5 })).toBe('ls -la');
    expect(summariseArgs({ file_path: '/tmp/x.ts' })).toBe('/tmp/x.ts');
  });

  it('falls back to the key names, then to nothing', () => {
    expect(summariseArgs({ alpha: 1, beta: 2 })).toBe('alpha, beta');
    expect(summariseArgs({})).toBe('');
    expect(summariseArgs('nope')).toBe('');
  });
});

describe('reduceSession', () => {
  it.each([false, true])('shows journaled OAuth feedback once with protocol ownership %s', (transcriptFromProtocol) => {
    const frame = {
      type: 'entry_appended',
      entry: {
        type: 'custom',
        id: 'mcp-authorization-notice',
        customType: 'po-notification',
        data: {
          version: 1,
          title: 'Pi',
          subtitle: 'po',
          body: 'Could not authorize agiflow-mcp: Connection timeout after 30000ms',
          level: 'warning',
        },
      },
    };
    const state = reduceSession(initialSessionState, frame, { transcriptFromProtocol });
    expect(state.entries).toEqual([expect.objectContaining({ kind: 'notice', text: frame.entry.data.body })]);
    expect(reduceSession(state, frame, { transcriptFromProtocol }).entries).toHaveLength(1);
    expect(
      reduceSession(initialSessionState, {
        ...frame,
        entry: { ...frame.entry, data: { ...frame.entry.data, body: '' } },
      }).entries,
    ).toEqual([]);
  });

  it('reconciles a journaled assistant before completion and ignores repeated completion', () => {
    const message = { role: 'assistant', content: [{ type: 'text', text: 'final' }] };
    const end = { type: 'message_end', entryId: 'canonical', message };
    const state = fold([
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'draft' } },
      { type: 'entry_appended', entry: { type: 'message', id: 'canonical', message } },
      end,
    ]);
    expect(state.entries).toHaveLength(1);
    expect(assistant(state)).toMatchObject({ id: 'canonical', text: 'final', streaming: false });
    const newer = reduceSession(state, {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'new' },
    });
    expect(reduceSession(newer, end)).toBe(newer);
  });

  it.each(['user', 'toolResult'])('does not close an assistant for a %s completion', (role) => {
    const state = fold([{ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'draft' } }]);
    expect(reduceSession(state, { type: 'message_end', message: { role, content: 'other' } })).toBe(state);
  });

  it.each(['message_start', 'message_update'])(
    'uses aggregate content from %s instead of also applying the delta',
    (type) => {
      const state = fold([
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'long draft' } },
        {
          type,
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: 'short' },
              { type: 'thinking', thinking: 'reason' },
            ],
          },
          assistantMessageEvent: { type: 'text_delta', delta: 'short' },
        },
      ]);
      expect(assistant(state)).toMatchObject({ text: 'short', thinking: 'reason', streaming: true });
      expect(assistant(reduceSession(state, { type: 'message_end', message: {} }))).toMatchObject({
        text: 'short',
        thinking: 'reason',
        streaming: false,
      });
    },
  );

  it.each(['', []])('treats explicit empty content as authoritative: %j', (content) => {
    const state = fold([
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'draft' } },
      { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'reason' } },
      { type: 'message_end', message: { role: 'assistant', content } },
    ]);
    expect(state.entries).toEqual([]);
  });

  it('matches journal-only tool history after an aggregate placeholder completes', () => {
    const message = {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'call', name: 'bash', arguments: { command: 'pwd' } }],
    };
    const journal = { type: 'entry_appended', entry: { type: 'message', id: 'canonical', message } };
    const started = fold([{ type: 'message_start', message: { role: 'assistant', content: [] } }]);
    expect(assistant(started)).toMatchObject({ text: '', thinking: '', streaming: true });
    const state = fold([journal, { type: 'message_end', entryId: 'canonical', message }], started);
    expect(state.entries).toEqual(fold([journal]).entries);
    expect(state.entries.map((entry) => entry.kind)).toEqual(['tool']);
  });

  const overflow = {
    role: 'assistant',
    content: [],
    stopReason: 'error',
    errorMessage: 'Antigravity prompt is too long. Run /compact. Authorization: Bearer secret-fixture',
  };
  const rejected = { type: 'message', id: 'overflow', turnId: 'turn', message: overflow };
  const resumed = {
    type: 'message',
    id: 'answer',
    turnId: 'turn',
    message: { role: 'assistant', stopReason: 'stop', content: 'done' },
  };
  const reopen = (...entries: unknown[]) =>
    foldDurableWindow({
      baseState: initialSessionState,
      previousEntries: [],
      contextEntries: [],
      projections: [],
      records: entries.map((entry) => ({ entry })),
      liveFrames: [],
      atLatest: true,
    });

  it('keeps a safe explanation for a terminal overflow, including old journals and notices', () => {
    const expected = 'Antigravity prompt is too long. Automatic compaction could not make it fit.';
    const live = fold([{ type: 'message_end', entryId: 'overflow', message: overflow }]);
    const notice = fold([{ type: 'error', message: overflow.errorMessage }]);
    for (const state of [live, notice, reopen(rejected), reopen(rejected, { ...resumed, turnId: 'later' })]) {
      expect(state.entries[0]).toMatchObject({ text: expected });
      expect(JSON.stringify(state.entries)).not.toMatch(/secret-fixture|\/compact/);
    }
  });

  it('omits a rejected legacy attempt only when its turn continues, including across history pages', () => {
    const first = { type: 'entry_appended', entry: rejected };
    const last = { type: 'entry_appended', entry: resumed };
    for (const state of [fold([first, last]), reopen(rejected, resumed), prependHistory(fold([last]), [first], 1)]) {
      expect(state.entries).toEqual([expect.objectContaining({ id: 'answer', text: 'done' })]);
      expect(state.restoredIds).toContain('overflow');
      expect(reduceSession(state, { type: 'message_end', entryId: rejected.id, message: overflow })).toBe(state);
    }
    expect(reopen(rejected, { ...rejected, id: 'second' }).entries.map((entry) => entry.id)).toEqual(['second']);
    expect(fold([first, { type: 'agent_settled', runId: 'turn' }, last]).entries.map((entry) => entry.id)).toEqual([
      'overflow',
      'settled:turn',
      'answer',
    ]);
  });

  it('keeps compaction busy without an empty answer, then shows the resumed answer once', () => {
    const waiting = fold([
      { type: 'agent_start' },
      { type: 'message_start', message: { role: 'assistant', content: [] } },
      { type: 'message_end', message: { role: 'assistant', content: [] } },
      { type: 'compaction_start' },
    ]);
    expect(waiting).toMatchObject({ compacting: true, streaming: true, entries: [] });
    const state = fold(
      [
        { type: 'compaction_end' },
        { type: 'message_start', message: { role: 'assistant', content: [] } },
        { type: 'entry_appended', entry: resumed },
        { type: 'message_end', entryId: resumed.id, message: resumed.message },
      ],
      waiting,
    );
    expect(state.compacting).toBe(false);
    expect(state.entries).toEqual(reopen(resumed).entries);
  });

  it.each([false, true])(
    'keeps a safe model failure through completion and journal replay (started: %s)',
    (started) => {
      const message = {
        role: 'assistant',
        content: [],
        stopReason: 'error',
        errorMessage: 'Authorization: Bearer secret-fixture',
      };
      const end = { type: 'message_end', entryId: 'failed-model', message };
      const journal = { type: 'entry_appended', entry: { type: 'message', id: 'failed-model', message } };
      const state = fold([
        ...(started ? [{ type: 'message_start', message: { role: 'assistant', content: [] } }] : []),
        end,
        journal,
        end,
        { type: 'agent_settled', runId: 'failed-run' },
      ]);
      expect(state.entries.filter((entry) => entry.kind === 'assistant')).toHaveLength(1);
      expect(assistant(state)).toMatchObject({
        id: 'failed-model',
        text: 'The model could not complete this response. Check the provider connection and try again.',
        streaming: false,
      });
      expect(assistant(fold([journal]))).toEqual(assistant(state));
      expect(JSON.stringify(state.entries)).not.toContain('secret-fixture');
      const next = fold(
        [
          { type: 'message_start', message: { role: 'assistant', content: [] } },
          {
            type: 'message_end',
            entryId: 'successful-model',
            message: { role: 'assistant', content: 'recovered', stopReason: 'stop' },
          },
        ],
        state,
      );
      expect(next.entries.find((entry) => entry.id === 'successful-model')).toMatchObject({ text: 'recovered' });
    },
  );

  describe('a model attempt that failed', () => {
    const FAILED = 'The model could not complete this response. Check the provider connection and try again.';
    const RETRIED = 'Retried after a connection problem';
    const failure = (id: string, content: unknown = []) => ({
      type: 'message',
      id,
      turnId: 'turn',
      message: { role: 'assistant', content, stopReason: 'error', errorMessage: 'Bearer secret-fixture' },
    });
    const frame = (entry: unknown) => ({ type: 'entry_appended', entry });
    const toolCall = {
      ...resumed,
      id: 'call-entry',
      message: {
        role: 'assistant',
        stopReason: 'toolUse',
        content: [{ type: 'toolCall', id: 'call', name: 'bash', arguments: { command: 'pwd' } }],
      },
    };

    it('becomes a quiet notice once the run recovers, live, reopened and across history pages', () => {
      const first = failure('failed');
      expect(fold([frame(first)]).entries[0]).toMatchObject({ kind: 'assistant', text: FAILED });
      for (const state of [
        fold([frame(first), frame(resumed)]),
        reopen(first, resumed),
        prependHistory(fold([frame(resumed)]), [frame(first)], 1),
      ]) {
        expect(state.entries).toMatchObject([
          { kind: 'notice', id: expect.stringMatching(/failed$/), text: RETRIED, tone: 'info' },
          { kind: 'assistant', id: 'answer', text: 'done' },
        ]);
        expect(JSON.stringify(state.entries)).not.toContain('secret-fixture');
      }
    });

    it('recovers through a tool call and after several failures', () => {
      const state = reopen(failure('one'), failure('two'), toolCall);
      expect(state.entries.map((entry) => entry.kind)).toEqual(['notice', 'notice', 'tool']);
      const live = fold([
        { type: 'message_end', entryId: 'one', message: failure('one').message },
        { type: 'tool_execution_start', toolCallId: 'call', toolName: 'bash', args: {} },
      ]);
      expect(live.entries.map((entry) => entry.kind)).toEqual(['notice', 'tool']);
    });

    it('keeps partial text the failed attempt had already written', () => {
      const state = reopen(failure('failed', [{ type: 'text', text: 'Half an answer' }]), resumed);
      expect(state.entries[0]).toMatchObject({ kind: 'assistant', text: `Half an answer\n\n${RETRIED}` });
    });

    it('keeps the failure when the run ends, another turn answers, or every retry fails', () => {
      const first = failure('failed');
      for (const state of [
        reopen(first, { ...resumed, turnId: 'later' }),
        reopen(first, failure('second')),
        fold([frame(first), { type: 'agent_settled', runId: 'turn' }, frame(resumed)]),
      ])
        expect(state.entries[0]).toMatchObject({ kind: 'assistant', text: FAILED });
    });
  });

  it('surfaces a safe reconnect notice for OAuth token refresh errors without leaking payloads', () => {
    const message = {
      role: 'assistant',
      content: [],
      stopReason: 'error',
      errorMessage:
        'OAuth refresh failed for openai-codex: OpenAI Codex token refresh failed (401): refresh_token_reused rt-secret-fixture',
    };
    const state = fold([{ type: 'entry_appended', entry: { type: 'message', id: 'oauth-failed', message } }]);
    expect(assistant(state)).toMatchObject({
      id: 'oauth-failed',
      text: 'Provider sign-in expired. Reconnect in Settings > Providers.',
      streaming: false,
    });
    expect(JSON.stringify(state.entries)).not.toContain('rt-secret-fixture');
  });

  it('reconciles an unkeyed live model failure with its journal entry', () => {
    const message = {
      role: 'assistant',
      timestamp: 300,
      model: 'test-model',
      content: [],
      stopReason: 'error',
      errorMessage: 'Bearer private-fixture',
    };
    const end = { type: 'message_end', message };
    const journal = {
      type: 'entry_appended',
      entry: { type: 'message', id: 'saved-failure', timestamp: 300, message },
    };
    const live = fold([
      { type: 'message_start', message: { ...message, stopReason: 'pending' } },
      end,
      end,
      journal,
      journal,
      end,
    ]);
    expect(live.entries).toHaveLength(1);
    expect(assistant(live)).toEqual(assistant(fold([journal])));
    expect(assistant(live)).toMatchObject({ id: 'saved-failure', timestamp: 300, model: 'test-model' });
    expect(JSON.stringify(live)).not.toContain('private-fixture');
  });

  it('removes an empty placeholder on completion without content', () => {
    const state = fold([
      { type: 'message_update', assistantMessageEvent: { type: 'text_start' } },
      { type: 'message_end', message: {} },
    ]);
    expect(state.entries).toEqual([]);
  });

  it('preserves thinking-only delta fallback on completion', () => {
    const state = fold([
      { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'reason' } },
      { type: 'message_end', message: {} },
    ]);
    expect(assistant(state)).toMatchObject({ text: '', thinking: 'reason', streaming: false });
  });

  it('reconciles presentation-shaped aggregate frames before a delayed message_start', () => {
    const message = {
      role: 'assistant',
      timestamp: 100,
      model: 'test',
      content: [
        { type: 'text', text: 'aggregate' },
        { type: 'thinking', thinking: 'reason' },
      ],
    };
    const state = fold([
      { type: 'message_update', assistantMessageEvent: { type: 'start' }, message },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ' next' } },
      { type: 'message_start', message: { ...message, content: [] } },
    ]);
    expect(state.entries).toHaveLength(1);
    expect(assistant(state)).toMatchObject({ text: 'aggregate next', thinking: 'reason', streaming: true });
  });

  it('uses start.partial aggregate content without appending it twice', () => {
    const partial = {
      role: 'assistant',
      timestamp: 100,
      content: [
        { type: 'text', text: 'aggregate' },
        { type: 'thinking', thinking: 'reason' },
      ],
    };
    const state = fold([
      { type: 'message_update', assistantMessageEvent: { type: 'start', partial } },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ' next' } },
    ]);
    expect(assistant(state)).toMatchObject({ text: 'aggregate next', thinking: 'reason', timestamp: 100 });
  });

  it('ignores delayed and duplicate starts without erasing or reopening the same message', () => {
    const message = { role: 'assistant', timestamp: 100, model: 'test', content: [] };
    const start = { type: 'message_start', message };
    const draft = fold([
      start,
      { type: 'message_update', message: { ...message, content: [{ type: 'text', text: 'answer' }] } },
    ]);
    expect(reduceSession(draft, start)).toBe(draft);
    const completed = reduceSession(draft, { type: 'message_end', message: { ...message, content: 'answer' } });
    expect(reduceSession(completed, start)).toBe(completed);
    const newer = reduceSession(completed, {
      type: 'message_start',
      message: { ...message, timestamp: 200, content: 'new' },
    });
    expect(newer.entries).toHaveLength(2);
    expect(newer.entries[1]).toMatchObject({ text: 'new', streaming: true, timestamp: 200 });
    expect(reduceSession(newer, start)).toBe(newer);
    const overlapping = reduceSession(draft, {
      type: 'message_start',
      message: { ...message, timestamp: 200, content: 'new' },
    });
    expect(overlapping.entries).toHaveLength(2);
    expect(overlapping.entries[0]).toMatchObject({ text: 'answer', streaming: false });
    expect(overlapping.entries[1]).toMatchObject({ text: 'new', streaming: true });
  });

  it('preserves provider identity during journal reload and ignores a late start', () => {
    const message = { role: 'assistant', timestamp: 100, model: 'test', content: [{ type: 'text', text: 'Answer' }] };
    const restored = fold([{ type: 'entry_appended', entry: { id: 'answer', type: 'message', message } }]);
    expect(assistant(restored)).toMatchObject({ timestamp: 100, model: 'test', text: 'Answer', streaming: false });
    expect(reduceSession(restored, { type: 'message_start', message: { ...message, content: [] } })).toBe(restored);
  });

  it('shows a host event that names its notice as a notice row, and hides one that does not', () => {
    const event = (id: string, details: unknown) => ({
      type: 'entry_appended',
      entry: {
        id,
        type: 'message',
        timestamp: 60,
        message: {
          role: 'custom',
          customType: 'po-runner-finished',
          content: 'Background runner build exited: failed, exit code 1.\nRunner ID: r1',
          display: true,
          details,
        },
      },
    });
    const state = fold([
      event('done', { notice: 'Background runner build finished · failed, exit 1' }),
      event('done', { notice: 'Background runner build finished · failed, exit 1' }),
      event('silent', { other: true }),
    ]);

    expect(state.entries).toEqual([
      expect.objectContaining({
        kind: 'notice',
        id: 'done',
        text: 'Background runner build finished · failed, exit 1',
        tone: 'info',
      }),
    ]);
  });

  it('projects the image from a detached exec completion even without the launch entry', () => {
    const image = {
      type: 'image',
      mimeType: 'image/png',
      ref: { entryId: 'job-result', path: ['details', 'result', 'content', 1] },
    };
    const content = [{ type: 'text', text: '{"savedPath":"image.png"}' }, image];
    const completion = {
      type: 'entry_appended',
      entry: {
        id: 'job-result',
        type: 'message',
        timestamp: 100,
        message: {
          role: 'custom',
          customType: 'po-codemode-finished',
          display: true,
          content: 'Background exec completed.',
          details: { id: 'job', status: 'completed', result: { content } },
        },
      },
    };
    expect(fold([completion, completion]).entries).toEqual([
      expect.objectContaining({
        kind: 'tool',
        id: 'job-result',
        name: 'exec',
        running: false,
        isError: false,
        result: { content, details: null },
      }),
    ]);
  });
  it('folds an attributed host input into one user entry that says who sent it', () => {
    const input = (id: string, details: unknown) => ({
      type: 'entry_appended',
      entry: {
        id,
        type: 'message',
        timestamp: 50,
        message: {
          role: 'custom',
          customType: 'po-input',
          content: 'Review the auth refactor.',
          display: true,
          details,
        },
      },
    });
    const main = { kind: 'agent', id: 'main', name: 'Main agent' };
    const restored = fold([input('task', { sender: main }), input('task', { sender: main })]);

    // Replayed once, attributed from the envelope's details rather than the text.
    expect(restored.entries).toEqual([
      expect.objectContaining({ kind: 'user', id: 'task', text: 'Review the auth refactor.', sender: main }),
    ]);
    // A malformed sender is dropped, not trusted; the input itself still shows.
    const malformed = fold([input('bad', { sender: { kind: 'boss', name: 'Me' } })]);
    expect(malformed.entries).toEqual([expect.objectContaining({ kind: 'user', text: 'Review the auth refactor.' })]);
    expect(malformed.entries[0]).not.toHaveProperty('sender');
    // A hosted person is journalled by id alone, so the page can look the name up; a nameless agent is dropped.
    const hosted = fold([input('hosted', { sender: { kind: 'human', id: 'u-member', name: '' } })]);
    expect(hosted.entries[0]).toMatchObject({ sender: { kind: 'human', id: 'u-member', name: '' } });
    const nameless = fold([input('nameless', { sender: { kind: 'agent', id: 'main', name: '' } })]);
    expect(nameless.entries[0]).not.toHaveProperty('sender');
    // Other custom messages stay out of the transcript.
    const other = fold([
      {
        type: 'entry_appended',
        entry: { id: 'x', type: 'message', message: { role: 'custom', customType: 'note', content: 'hidden' } },
      },
    ]);
    expect(other.entries).toEqual([]);
  });
  it.each([false, true])('keeps attributed image blocks, including image-only input (text: %s)', (withText) => {
    const sender = { kind: 'human', id: 'u-owner', name: 'Ada Lee' };
    const image = { type: 'image', mimeType: 'image/png', data: 'cGl4ZWw=' };
    const input = {
      type: 'entry_appended',
      entry: {
        id: 'photo',
        type: 'message',
        message: {
          role: 'custom',
          customType: 'po-input',
          display: true,
          content: [...(withText ? [{ type: 'text', text: 'Look here' }] : []), image],
          details: { sender },
        },
      },
    };
    const restored = fold([input, input]);
    expect(restored.entries).toEqual([
      expect.objectContaining({
        kind: 'user',
        id: 'photo',
        text: withText ? 'Look here' : '',
        sender,
        images: [{ mimeType: image.mimeType, data: image.data }],
      }),
    ]);
    expect(restored.entries[0]).not.toHaveProperty('humanAuthor');
  });
  it('does not let another participant with identical text claim a local optimistic row', () => {
    const pending = appendUserPrompt(initialSessionState, 'Review this');
    const sender = { kind: 'human', id: 'u-other', name: 'Morgan Chen' };
    const state = reduceSession(pending, {
      type: 'entry_appended',
      entry: {
        id: 'other',
        type: 'message',
        message: {
          role: 'custom',
          customType: 'po-input',
          display: true,
          content: 'Review this',
          details: { sender },
        },
      },
    });
    expect(state.entries).toHaveLength(2);
    expect(state.entries[0]).not.toHaveProperty('sender');
    expect(state.entries[1]).toMatchObject({ id: 'other', sender });
    expect(state.pendingUserEntries).toEqual(pending.pendingUserEntries);
  });
  it('shows an intercom message as its sender, named for a person and never by member id', () => {
    const message = (details: unknown) => ({
      type: 'entry_appended',
      entry: {
        id: 'm',
        type: 'message',
        message: { role: 'custom', customType: 'intercom_message', content: 'raw text', details },
      },
    });
    const named = fold([
      message({ kind: 'ask', from: { name: 'faris-c-6', agent: 'po-developer' }, message: 'Need a default?' }),
    ]);
    expect(named.entries).toEqual([
      expect.objectContaining({
        kind: 'intercom',
        intent: 'ask',
        name: 'Faris',
        seed: 'faris-c-6',
        role: 'po-developer',
        text: 'Need a default?',
      }),
    ]);
    const plain = fold([message({ kind: 'send', from: { name: 'reviewer' }, message: 'Done.' })]);
    expect(plain.entries[0]).toMatchObject({ name: 'reviewer', role: '' });
    expect(plain.entries[0]).not.toHaveProperty('sessionId');
    // A network peer keeps who and where it is, so the row can link back to it.
    const peer = fold([
      message({
        kind: 'send',
        from: { name: 'Rhea', role: 'session', sessionId: 'host-b/s-9', hostName: 'Studio' },
        toName: 'Ops',
        message: 'Shipped.',
      }),
    ]);
    expect(peer.entries[0]).toMatchObject({
      name: 'Rhea',
      senderRole: 'session',
      sessionId: 'host-b/s-9',
      hostName: 'Studio',
      recipientName: 'Ops',
    });
    expect(fold([message({ kind: 'send', from: { name: 'x' }, message: '  ' })]).entries).toEqual([]);
    expect(fold([message({ kind: 'shout', from: { name: 'x' }, message: 'hi' })]).entries).toEqual([]);
  });

  it('shows each message an inbox delivery gathered as its own sender, live, reloaded and paged in', () => {
    const entry = {
      id: 'digest',
      type: 'message',
      turnId: 't1',
      message: {
        role: 'custom',
        customType: 'intercom_message',
        content: 'Inbox: 2 messages',
        details: {
          kind: 'send',
          from: { name: 'Inbox', role: 'session', sessionId: 'me' },
          message: 'Inbox: 2 messages',
          messages: [
            { kind: 'send', from: { name: 'Rhea', role: 'session', sessionId: 's-1' }, message: 'Shipped.' },
            { kind: 'ask', from: { name: 'Ops', role: 'session', sessionId: 's-2' }, message: 'Which branch?' },
          ],
        },
      },
    };
    const frame = { type: 'entry_appended', entry };
    const expected = [
      { kind: 'intercom', name: 'Rhea', sessionId: 's-1', intent: 'send', text: 'Shipped.', turnId: 't1' },
      { kind: 'intercom', name: 'Ops', sessionId: 's-2', intent: 'ask', text: 'Which branch?', turnId: 't1' },
    ];
    const reloaded = foldDurableWindow({
      baseState: initialSessionState,
      previousEntries: [],
      contextEntries: [],
      projections: [],
      records: [{ entry }],
      liveFrames: [],
      atLatest: true,
    });
    // The second copy of a frame is a re-attach and must add nothing.
    for (const state of [fold([frame, frame]), reloaded, prependHistory(initialSessionState, [frame], 1)]) {
      expect(state.entries).toMatchObject(expected);
      expect(new Set(state.entries.map((item) => item.id)).size).toBe(2);
      expect(new Set(state.entries.map(stableEntryKey))).toEqual(new Set(['digest', 'digest#1']));
    }
  });

  it('ignores frames it does not model', () => {
    expect(reduceSession(initialSessionState, { type: 'something_new' })).toBe(initialSessionState);
  });

  it('removes a widget when its session clears the widget lines', () => {
    const visible = reduceSession(initialSessionState, {
      type: 'extension_ui_request',
      method: 'setWidget',
      widgetKey: 'workflow-mcp-progress',
      widgetLines: ['running'],
    });
    const cleared = reduceSession(visible, {
      type: 'extension_ui_request',
      method: 'setWidget',
      widgetKey: 'workflow-mcp-progress',
    });

    expect(visible.widgets).toEqual(['workflow-mcp-progress']);
    expect(cleared.widgets).toEqual([]);
  });

  it('streams assistant text into one entry', () => {
    const state = fold([
      { type: 'agent_start' },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hello ' } },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'world' } },
    ]);

    expect(state.streaming).toBe(true);
    expect(state.entries).toHaveLength(1);
    expect(assistant(state).text).toBe('Hello world');
    expect(assistant(state).streaming).toBe(true);
  });

  it('keeps thinking separate from the answer', () => {
    const state = fold([
      { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'weighing options' } },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'done' } },
    ]);

    expect(assistant(state).thinking).toBe('weighing options');
    expect(assistant(state).text).toBe('done');
  });

  it('prefers the final message text when it is richer than the deltas', () => {
    const state = fold([
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'par' } },
      { type: 'message_end', message: { content: [{ type: 'text', text: 'partial then whole' }] } },
    ]);

    expect(assistant(state).text).toBe('partial then whole');
    expect(assistant(state).streaming).toBe(false);
  });

  it('keeps the streamed text when the final message carries none', () => {
    const state = fold([
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'streamed' } },
      { type: 'message_end', message: {} },
    ]);

    expect(assistant(state).text).toBe('streamed');
  });

  it('opens a fresh entry after one closes', () => {
    const state = fold([
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'first' } },
      { type: 'message_end', message: {} },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'second' } },
    ]);

    expect(state.entries.filter((entry) => entry.kind === 'assistant')).toHaveLength(2);
  });

  it('tracks a tool call from start to result', () => {
    const state = fold([
      { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'pnpm test' } },
      {
        type: 'tool_execution_update',
        toolCallId: 'c1',
        partialResult: { content: [{ type: 'text', text: 'running' }] },
      },
      {
        type: 'tool_execution_end',
        toolCallId: 'c1',
        result: { content: [{ type: 'text', text: '11 passed' }] },
        isError: false,
      },
    ]);

    expect(tool(state)).toMatchObject({
      name: 'bash',
      argSummary: 'pnpm test',
      output: '11 passed',
      isError: false,
      running: false,
    });
  });

  it('keeps the raw call and result for a plugin renderer, partial first', () => {
    const start = fold([
      { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read', args: { path: 'a.ts', offset: 3 } },
    ]);
    expect(tool(start).args).toEqual({ path: 'a.ts', offset: 3 });
    expect(tool(start).result).toBeNull();

    const partial = reduceSession(start, {
      type: 'tool_execution_update',
      toolCallId: 'c1',
      partialResult: { content: [{ type: 'text', text: 'half' }], details: { lines: 1 } },
    });
    expect(tool(partial).result).toEqual({ content: [{ type: 'text', text: 'half' }], details: { lines: 1 } });

    const done = reduceSession(partial, {
      type: 'tool_execution_end',
      toolCallId: 'c1',
      result: {
        content: [
          { type: 'text', text: 'all' },
          { type: 'image', data: 'x' },
        ],
        details: { lines: 2 },
      },
      isError: false,
    });
    expect(tool(done).result).toEqual({
      content: [
        { type: 'text', text: 'all' },
        { type: 'image', data: 'x' },
      ],
      details: { lines: 2 },
    });
    expect(tool(done).output).toBe('all');
  });

  it('tolerates a tool start without args and a result without content', () => {
    const state = fold([
      { type: 'tool_execution_start', toolCallId: 'c9', toolName: 'read' },
      { type: 'tool_execution_end', toolCallId: 'c9', result: { details: 'only' }, isError: false },
    ]);
    expect(tool(state).args).toEqual({});
    expect(tool(state).result).toEqual({ content: [], details: 'only' });
  });

  it('marks a failing tool call', () => {
    const state = fold([
      { type: 'tool_execution_start', toolCallId: 'c2', toolName: 'bash', args: {} },
      { type: 'tool_execution_end', toolCallId: 'c2', result: {}, isError: true },
    ]);

    expect(tool(state).isError).toBe(true);
  });

  it('ignores tool updates for a call it never saw', () => {
    const state = reduceSession(initialSessionState, { type: 'tool_execution_end', toolCallId: 'ghost', result: {} });
    expect(state.entries).toHaveLength(0);
  });

  it('tracks a live protocol tool outside the authoritative transcript until it ends', () => {
    const started = reduceSession(
      initialSessionState,
      { type: 'tool_execution_start', toolCallId: 'live-1', toolName: 'ask_user_question', args: { questions: [] } },
      { transcriptFromProtocol: true },
    );

    expect(started.entries).toEqual([]);
    expect(started.activeTools).toMatchObject([
      { toolCallId: 'live-1', name: 'ask_user_question', args: { questions: [] }, running: true },
    ]);

    const ended = reduceSession(
      started,
      { type: 'tool_execution_end', toolCallId: 'live-1', result: { content: [] } },
      { transcriptFromProtocol: true },
    );
    expect(ended.activeTools).toEqual([]);
  });

  it('closes the open answer when a tool starts, so output is not appended to it', () => {
    const state = fold([
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'calling a tool' } },
      { type: 'tool_execution_start', toolCallId: 'c3', toolName: 'read', args: {} },
    ]);

    expect(assistant(state).streaming).toBe(false);
  });

  it('settles the run and clears run-owned input', () => {
    let active = reduceSession(initialSessionState, { type: 'agent_start' });
    active = reduceSession(
      active,
      { type: 'tool_execution_start', toolCallId: 'call-ask', toolName: 'ask_user_question', args: {} },
      { transcriptFromProtocol: true },
    );
    active = reduceSession(active, {
      type: 'extension_ui_request',
      id: 'request-ask',
      method: 'select',
      options: ['continue'],
    });
    expect(active.dialog).not.toBeNull();
    expect(active.activeTools).toMatchObject([{ toolCallId: 'call-ask' }]);

    const state = reduceSession(active, { type: 'agent_settled' }, { transcriptFromProtocol: true });

    expect(state.streaming).toBe(false);
    expect(state.settled).toBe(true);
    expect(state.activeTools).toEqual([]);
    expect(state.dialog).toBeNull();
  });

  it('restores a settlement divider at its chronological turn boundary', () => {
    const state = reduceSession(
      {
        ...initialSessionState,
        entries: [
          { kind: 'user', id: 'u1', text: 'first', timestamp: 100 },
          { kind: 'assistant', id: 'a1', text: 'one', thinking: '', streaming: false, timestamp: 200 },
          { kind: 'user', id: 'u2', text: 'second', timestamp: 300 },
          { kind: 'assistant', id: 'a2', text: 'two', thinking: '', streaming: false, timestamp: 400 },
        ],
        nextId: 5,
      },
      { type: 'agent_settled', timestamp: 250 },
      { transcriptFromProtocol: true },
    );

    expect(state.entries.map((entry) => entry.kind)).toEqual(['user', 'assistant', 'settled', 'user', 'assistant']);
  });

  it('unwraps replayed frames', () => {
    const state = reduceSession(initialSessionState, {
      type: 'replay',
      frame: { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'missed' } },
    });

    expect(assistant(state).text).toBe('missed');
  });

  it('ignores a replay envelope with no frame', () => {
    expect(reduceSession(initialSessionState, { type: 'replay' })).toBe(initialSessionState);
  });

  it('reads the agent facts out of get_state', () => {
    const state = reduceSession(initialSessionState, {
      type: 'response',
      command: 'get_state',
      data: {
        model: { id: 'gpt-5.3' },
        thinkingLevel: 'high',
        sessionId: 'abc',
        sessionName: 'work',
        messageCount: 3,
        isStreaming: true,
      },
    });

    expect(state.agent).toEqual({
      model: 'gpt-5.3',
      provider: '',
      thinkingLevel: 'high',
      sessionId: 'abc',
      sessionName: 'work',
      messageCount: 3,
      isStreaming: true,
    });
    expect(state).toMatchObject({ streaming: true, settled: false });
  });

  it('uses the authoritative get_state lifecycle without adding a transcript entry', () => {
    const active = { ...initialSessionState, streaming: true, settled: false };
    const state = reduceSession(active, { type: 'response', command: 'get_state', data: { isStreaming: false } });

    expect(state).toMatchObject({ streaming: false, settled: true });
    expect(state.entries).toEqual([]);
    expect(state.agent?.model).toBe('unknown');
  });

  it('keeps the provider get_state names, so a pick can address the same model', () => {
    const state = reduceSession(initialSessionState, {
      type: 'response',
      command: 'get_state',
      data: { model: { id: 'gpt-5.6', provider: 'openai' }, thinkingLevel: 'high' },
    });
    expect(state.agent?.provider).toBe('openai');
  });

  it('lists the models and thinking levels the session offers, dropping malformed ones', () => {
    const state = fold([
      {
        type: 'response',
        command: 'get_available_models',
        data: {
          models: [
            { provider: 'openai', id: 'gpt-5.6', name: 'GPT 5.6', reasoning: true, api: 'x' },
            { provider: 'anthropic', id: 'claude-opus-5' },
            { id: 'no-provider' },
            'junk',
          ],
        },
      },
      { type: 'response', command: 'get_available_thinking_levels', data: { levels: ['off', 'high', 7] } },
    ]);

    expect(state.models).toEqual([
      { provider: 'openai', id: 'gpt-5.6', name: 'GPT 5.6', reasoning: true },
      { provider: 'anthropic', id: 'claude-opus-5', name: 'claude-opus-5', reasoning: false },
    ]);
    expect(state.thinkingLevels).toEqual(['off', 'high']);
  });

  it('moves the chip to the model a set_model reply confirms', () => {
    const state = fold([
      { type: 'response', command: 'get_state', data: { model: { id: 'a', provider: 'p' }, thinkingLevel: 'low' } },
      { type: 'response', command: 'set_model', success: true, data: { id: 'b', provider: 'q', name: 'B' } },
    ]);

    expect(state.agent).toMatchObject({ model: 'b', provider: 'q', thinkingLevel: 'low' });
  });

  it('ignores a set_model reply before the agent facts exist', () => {
    const state = reduceSession(initialSessionState, {
      type: 'response',
      command: 'set_model',
      success: true,
      data: { id: 'b', provider: 'q' },
    });
    expect(state).toBe(initialSessionState);
  });

  it('follows a thinking level the agent switched on its own behalf', () => {
    const state = fold([
      {
        type: 'response',
        command: 'get_state',
        data: { model: { id: 'a', provider: 'p' }, thinkingLevel: 'medium' },
      },
      { type: 'thinking_level_changed', level: 'max' },
    ]);

    expect(state.agent).toMatchObject({ model: 'a', provider: 'p', thinkingLevel: 'max' });
  });

  it('ignores a thinking level change before the agent facts exist', () => {
    const state = reduceSession(initialSessionState, { type: 'thinking_level_changed', level: 'max' });
    expect(state).toBe(initialSessionState);
  });

  it('keeps the level it has when a thinking level change carries none', () => {
    const state = fold([
      {
        type: 'response',
        command: 'get_state',
        data: { model: { id: 'a', provider: 'p' }, thinkingLevel: 'medium' },
      },
      { type: 'thinking_level_changed' },
    ]);

    expect(state.agent?.thinkingLevel).toBe('medium');
  });

  it('follows a model the runtime journalled, because Pi reports none on the wire', () => {
    const state = fold([
      {
        type: 'response',
        command: 'get_state',
        data: { model: { id: 'a', provider: 'p' }, thinkingLevel: 'medium' },
      },
      {
        type: 'entry_appended',
        entry: { type: 'custom', customType: 'po-agent-model', data: { provider: 'anthropic', id: 'opus' } },
      },
    ]);

    expect(state.agent).toMatchObject({ model: 'opus', provider: 'anthropic', thinkingLevel: 'medium' });
  });

  it('ignores a journalled model before the agent facts exist', () => {
    const state = reduceSession(initialSessionState, {
      type: 'entry_appended',
      entry: { type: 'custom', customType: 'po-agent-model', data: { provider: 'anthropic', id: 'opus' } },
    });

    expect(state.agent).toBeNull();
  });

  it('keeps the model it has when a journalled model names no provider', () => {
    const state = fold([
      {
        type: 'response',
        command: 'get_state',
        data: { model: { id: 'a', provider: 'p' }, thinkingLevel: 'medium' },
      },
      { type: 'entry_appended', entry: { type: 'custom', customType: 'po-agent-model', data: { id: 'opus' } } },
    ]);

    expect(state.agent).toMatchObject({ model: 'a', provider: 'p' });
  });

  it('surfaces a refused pick as an error notice, and stays quiet for other refusals', () => {
    const refused = reduceSession(initialSessionState, {
      type: 'response',
      command: 'set_model',
      success: false,
      error: 'Model not found: openai/nope',
    });
    expect(refused.entries).toEqual([
      { kind: 'notice', id: 'n1', text: 'Model not found: openai/nope', tone: 'error' },
    ]);

    const bare = reduceSession(initialSessionState, {
      type: 'response',
      command: 'set_thinking_level',
      success: false,
    });
    expect(bare.entries[0]).toMatchObject({ kind: 'notice', text: 'The agent refused set_thinking_level.' });

    expect(reduceSession(initialSessionState, { type: 'response', command: 'get_state', success: false })).toBe(
      initialSessionState,
    );
  });

  it('restores the selected prompt after tree navigation and surfaces a refusal', () => {
    const rewound = reduceSession(initialSessionState, {
      type: 'response',
      command: 'navigate_tree',
      success: true,
      data: { leafId: 'parent-1', editorText: 'revise this prompt', cancelled: false },
    });
    expect(rewound.editorTextRequest).toEqual({ id: 'rewind:parent-1:1', text: 'revise this prompt' });

    const refused = reduceSession(initialSessionState, {
      type: 'response',
      command: 'navigate_tree',
      success: false,
      error: 'Wait for the current response to finish before navigating the session tree.',
    });
    expect(refused.entries[0]).toMatchObject({ kind: 'notice', tone: 'error' });
  });

  it('restores rewound prose without composer notes and says attachments stay behind', () => {
    const raw =
      'Fix it.\n\nAttached file "spec.pdf" (application/pdf, 3 bytes) saved at /tmp/spec.pdf. To send it to a tool\'s file parameter, pass {"path": "/tmp/spec.pdf"}.';
    const rewound = reduceSession(initialSessionState, {
      type: 'response',
      command: 'rewind',
      success: true,
      data: { editorText: raw, cancelled: false },
    });
    expect(rewound.editorTextRequest).toEqual({ id: 'rewind:root:1', text: 'Fix it.' });
    expect(rewound.entries.at(-1)).toMatchObject({ kind: 'notice', tone: 'info', text: REWIND_ATTACHMENTS_NOTICE });

    const plain = reduceSession(initialSessionState, {
      type: 'response',
      command: 'rewind',
      success: true,
      data: { editorText: 'Just words', cancelled: false },
    });
    expect(plain.editorTextRequest?.text).toBe('Just words');
    expect(plain.entries).toHaveLength(0);

    const cancelled = reduceSession(initialSessionState, {
      type: 'response',
      command: 'rewind',
      success: true,
      data: { cancelled: true },
    });
    expect(cancelled.editorTextRequest).toBeNull();
  });

  it('reads usage out of get_session_stats', () => {
    const state = reduceSession(initialSessionState, {
      type: 'response',
      command: 'get_session_stats',
      data: {
        tokens: { total: 105_000 },
        cost: 0.84,
        contextUsage: { tokens: 82_400, contextWindow: 200_000, percent: 41 },
      },
    });

    expect(state.stats).toEqual({
      cost: 0.84,
      totalTokens: 105_000,
      contextPercent: 41,
      contextTokens: 82_400,
      contextWindow: 200_000,
    });
  });

  it('leaves context null when the session omits it', () => {
    const state = reduceSession(initialSessionState, {
      type: 'response',
      command: 'get_session_stats',
      data: { tokens: {}, cost: 0 },
    });

    expect(state.stats?.contextPercent).toBeNull();
  });

  it('bills the streaming message on top of the last figure Pi reported', () => {
    const reported = reduceSession(initialSessionState, {
      type: 'response',
      command: 'get_session_stats',
      data: { tokens: { total: 105_000 }, cost: 0.84 },
    });

    const streaming = reduceSession(reported, {
      type: 'message_update',
      usage: { cost: { total: 0.07 } },
    });

    expect(streaming.stats?.cost).toBe(0.84);
    expect(streaming.liveCost).toBe(0.07);
  });

  it('drops the streaming delta once Pi counts the message', () => {
    const streaming = reduceSession(initialSessionState, {
      type: 'message_update',
      usage: { cost: { total: 0.07 } },
    });
    expect(streaming.liveCost).toBe(0.07);

    const counted = reduceSession(streaming, {
      type: 'response',
      command: 'get_session_stats',
      data: { tokens: { total: 105_000 }, cost: 0.91 },
    });

    // 0.91 already includes the 0.07; keeping the delta would bill it twice.
    expect(counted.stats?.cost).toBe(0.91);
    expect(counted.liveCost).toBe(0);
  });

  it('keeps the durable subagent spend a restarted server reports', () => {
    const state = reduceSession(initialSessionState, {
      type: 'response',
      command: 'get_session_stats',
      data: { tokens: { total: 10 }, cost: 0.4, costBreakdown: { own: 0.4, agents: 1.25, total: 1.65 } },
    });

    expect(state.stats).toMatchObject({ cost: 0.4, agentCost: 1.25 });
    const legacy = reduceSession(initialSessionState, {
      type: 'response',
      command: 'get_session_stats',
      data: { tokens: { total: 10 }, cost: 0.4 },
    });
    expect(legacy.stats).not.toHaveProperty('agentCost');
  });
  it('reads streaming usage even when the protocol owns the transcript', () => {
    const state = reduceSession(
      initialSessionState,
      { type: 'message_update', usage: { cost: { total: 0.05 } } },
      { transcriptFromProtocol: true },
    );

    expect(state.liveCost).toBe(0.05);
  });

  it('reports no live cost for a provider that prices only on completion', () => {
    const state = reduceSession(initialSessionState, {
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'hi' },
    });

    expect(state.liveCost).toBe(0);
  });
  it('keeps only well-formed commands', () => {
    const state = reduceSession(initialSessionState, {
      type: 'response',
      command: 'get_commands',
      data: { commands: [{ name: 'mode', description: 'pick' }, { description: 'no name' }, 'junk'] },
    });

    expect(state.commands).toEqual([
      { name: 'mode', description: 'pick' },
      { name: 'compact', description: 'Manually compact the session context' },
      { name: 'clear', description: 'Start fresh: Po forgets the conversation so far, the transcript stays' },
    ]);
  });

  it('lets an extension keep a name a built-in also claims', () => {
    const state = reduceSession(initialSessionState, {
      type: 'response',
      command: 'get_commands',
      data: { commands: [{ name: 'compact', description: 'the extension one' }] },
    });

    expect(state.commands).toEqual([
      { name: 'compact', description: 'the extension one' },
      { name: 'clear', description: 'Start fresh: Po forgets the conversation so far, the transcript stays' },
    ]);
  });

  it('keeps the known commands and shows no notice when a background command refresh fails', () => {
    const loaded = reduceSession(initialSessionState, {
      type: 'response',
      command: 'get_commands',
      data: { commands: [{ name: 'mode', description: 'pick' }] },
    });
    const failure = { type: 'response', success: false, error: 'The Po server could not complete the request.' };

    expect(reduceSession(loaded, { ...failure, command: 'get_commands' })).toBe(loaded);
    expect(reduceSession(loaded, { ...failure, command: 'prompt' }).entries).toMatchObject([
      { kind: 'notice', tone: 'error', text: failure.error },
    ]);
  });

  it('ignores responses with no data and unknown commands', () => {
    expect(reduceSession(initialSessionState, { type: 'response', command: 'get_state' })).toBe(initialSessionState);
    expect(reduceSession(initialSessionState, { type: 'response', command: 'other', data: {} })).toBe(
      initialSessionState,
    );
  });

  it('captures a dialog request and drops an unknown method', () => {
    const opened = reduceSession(initialSessionState, {
      type: 'extension_ui_request',
      id: 'r1',
      method: 'select',
      title: 'pick one',
      options: ['a', 'b'],
    });
    expect(opened.dialog).toMatchObject({ id: 'r1', method: 'select', options: ['a', 'b'] });
    expect(clearDialog(opened).dialog).toBeNull();

    expect(reduceSession(initialSessionState, { type: 'extension_ui_request', method: 'theme' }).dialog).toBeNull();
  });

  it('defaults a dialog title and tolerates missing options', () => {
    const state = reduceSession(initialSessionState, { type: 'extension_ui_request', id: 'r2', method: 'input' });
    expect(state.dialog?.title).toBe('The agent needs an answer');
    expect(state.dialog?.options).toEqual([]);
  });

  it('keeps option descriptions aligned with the options it keeps', () => {
    const state = reduceSession(initialSessionState, {
      type: 'extension_ui_request',
      id: 'r3',
      method: 'select',
      options: ['None', '', 'Anouk Vos'],
      descriptions: ['', 'dropped', 'Video & visual concepts'],
    });
    expect(state.dialog).toMatchObject({
      options: ['None', 'Anouk Vos'],
      descriptions: ['', 'Video & visual concepts'],
    });
    const plain = reduceSession(initialSessionState, {
      type: 'extension_ui_request',
      id: 'r4',
      method: 'select',
      options: ['a'],
    });
    expect(plain.dialog).not.toHaveProperty('descriptions');
  });
  it('keeps only inline raster option icons, aligned with the options it keeps', () => {
    const png = 'data:image/png;base64,AA==';
    const state = reduceSession(initialSessionState, {
      type: 'extension_ui_request',
      id: 'r5',
      method: 'select',
      options: ['None', 'Kit', '', 'Anouk Vos', 'Ivo'],
      icons: ['', 'https://cdn.test/kit.png', png, png, 'data:image/svg+xml;base64,PHN2Zy8+'],
    });
    expect(state.dialog).toMatchObject({ options: ['None', 'Kit', 'Anouk Vos', 'Ivo'], icons: ['', '', png, ''] });
    const unsafe = reduceSession(initialSessionState, {
      type: 'extension_ui_request',
      id: 'r6',
      method: 'select',
      options: ['Kit'],
      icons: ['javascript:alert(1)'],
    });
    expect(unsafe.dialog).not.toHaveProperty('icons');
  });
  it('keeps the latest extension editor replacement for the composer', () => {
    const state = reduceSession(initialSessionState, {
      type: 'extension_ui_request',
      id: 'voice-result-1',
      method: 'set_editor_text',
      text: 'transcribed in the browser',
    });

    expect(state.editorTextRequest).toEqual({ id: 'voice-result-1', text: 'transcribed in the browser' });
  });

  it('keeps the mode catalog the runtime journals and ignores other custom entries', () => {
    const projection = { version: 1, revision: 2, modes: [{ id: 'help', label: 'Help', activation: 'active' }] };
    const reported = reduceSession(initialSessionState, {
      type: 'entry_appended',
      entry: { type: 'custom', customType: 'po-modes', data: projection },
    });
    expect(reported.modes).toEqual(projection);

    const other = reduceSession(reported, {
      type: 'entry_appended',
      entry: { type: 'custom', customType: 'agent-harness-plan-mode', data: { version: 2 } },
    });
    expect(other.modes).toEqual(projection);
    expect(reduceSession(initialSessionState, { type: 'entry_appended', entry: 'junk' }).modes).toBeNull();
  });

  it('restores live selection statuses from the journalled context projection', () => {
    const projection = {
      version: 1,
      revision: 3,
      selection: { preset: 'copilot', domains: ['default', 'web'], profile: 'writer' },
      groups: [],
      totalTokens: 0,
      inactiveTokens: 0,
      estimator: 'gpt-tokenizer',
    };
    const restored = reduceSession(initialSessionState, {
      type: 'entry_appended',
      entry: { type: 'custom', customType: 'po-context', data: projection },
    });
    expect(restored.context).toEqual(projection);
    expect(restored.statuses).toMatchObject({
      'po-preset': '*writer*:[copilot]:default,web',
      'po-domain': 'default,web',
      'po-profile': 'writer',
    });

    const legacy = reduceSession(initialSessionState, {
      type: 'entry_appended',
      entry: { type: 'custom', customType: 'po-context', data: { ...projection, selection: undefined } },
    });
    expect(legacy.context).toEqual({ ...projection, selection: undefined });
    expect(legacy.statuses).toEqual({});
  });

  it('closes only the matching dialog when the hub reports it answered', () => {
    const opened = reduceSession(initialSessionState, {
      type: 'extension_ui_request',
      id: 'r1',
      method: 'select',
      options: ['a'],
    });
    expect(reduceSession(opened, { type: 'extension_ui_answered', id: 'other' }).dialog).not.toBeNull();
    expect(reduceSession(opened, { type: 'extension_ui_answered', id: 'r1' }).dialog).toBeNull();
    // Replay order: an answered request opens and closes again, ending shut.
    const replayed = [
      { type: 'extension_ui_request', id: 'r1', method: 'select', options: ['a'] },
      { type: 'extension_ui_answered', id: 'r1' },
    ].reduce((carried, frame) => reduceSession(carried, frame), initialSessionState);
    expect(replayed.dialog).toBeNull();
  });

  it('records errors as notices', () => {
    const state = fold([
      { type: 'error', message: 'provider refused' },
      { type: 'extension_error', error: 'extension blew up' },
      { type: 'error' },
    ]);

    const notices = state.entries.filter((entry) => entry.kind === 'notice');
    expect(notices.map((entry) => entry.text)).toEqual([
      'provider refused',
      'extension blew up',
      'The agent reported an error.',
    ]);
  });

  it('records the prompt locally because Pi does not echo it', () => {
    const state = appendUserPrompt(initialSessionState, 'do the thing');
    expect(state.entries[0]).toMatchObject({ kind: 'user', text: 'do the thing' });
  });

  it('retains supported images on an optimistic prompt', () => {
    const images = [{ data: 'cG5n', mimeType: 'image/png' }];
    const state = appendUserPrompt(initialSessionState, 'review this', images);
    expect(state.entries[0]).toMatchObject({ kind: 'user', text: 'review this', images });
    expect(state.pendingUserEntries[0]).toMatchObject({ text: 'review this', images });
  });
});

describe('agent notifications', () => {
  it('renders notify requests as timeline notices with their tone', () => {
    let state = initialSessionState;
    state = reduceSession(state, {
      type: 'extension_ui_request',
      id: 'n1',
      method: 'notify',
      message: 'Preset minimal is pending; the current process remains active.',
      notifyType: 'info',
    });
    state = reduceSession(state, {
      type: 'extension_ui_request',
      id: 'n2',
      method: 'notify',
      message: 'The switch failed.',
      notifyType: 'error',
    });
    const notices = state.entries.filter((entry) => entry.kind === 'notice');
    expect(notices).toHaveLength(2);
    expect(notices[0]).toMatchObject({ tone: 'info', text: expect.stringContaining('minimal is pending') });
    expect(notices[1]).toMatchObject({ tone: 'error' });
    // A notify never opens a dialog.
    expect(state.dialog).toBeNull();
  });
});

describe('restoring a journalled transcript', () => {
  const journal = (id: string, message: Record<string, unknown>) => ({
    type: 'entry_appended',
    entry: { type: 'message', id, message },
  });

  it('folds journalled messages into the timeline the live stream would have built', () => {
    let state = initialSessionState;
    state = reduceSession(
      state,
      journal('e1', { role: 'user', content: [{ type: 'text', text: 'summarise the diff' }] }),
    );
    state = reduceSession(
      state,
      journal('e2', {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'checking the tree' },
          { type: 'text', text: 'running git status' },
          { type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'git status' } },
        ],
      }),
    );
    state = reduceSession(
      state,
      journal('e3', {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'bash',
        content: [{ type: 'text', text: 'M src/index.ts' }],
        details: { exitCode: 0 },
        isError: false,
      }),
    );

    expect(state.entries.map((entry) => entry.kind)).toEqual(['user', 'assistant', 'tool']);
    const [user, assistant, tool] = state.entries;
    expect(user).toMatchObject({ kind: 'user', text: 'summarise the diff' });
    // A restored reply is finished, so it must not wear the streaming cursor.
    expect(assistant).toMatchObject({
      kind: 'assistant',
      text: 'running git status',
      thinking: 'checking the tree',
      streaming: false,
    });
    expect(tool).toMatchObject({
      kind: 'tool',
      toolCallId: 'call-1',
      name: 'bash',
      argSummary: 'git status',
      output: 'M src/index.ts',
      isError: false,
      running: false,
    });
  });

  it('restores supported images from journalled user content', () => {
    const state = reduceSession(
      initialSessionState,
      journal('e1', {
        role: 'user',
        content: [
          { type: 'text', text: 'review this' },
          { type: 'image', data: 'cG5n', mimeType: 'image/png' },
          { type: 'image', data: 'c3Zn', mimeType: 'image/svg+xml' },
        ],
      }),
    );

    expect(state.entries[0]).toEqual({
      kind: 'user',
      id: 'e1',
      text: 'review this',
      images: [{ data: 'cG5n', mimeType: 'image/png' }],
    });
  });

  it('marks a call whose result never came as still running, and a failed one as an error', () => {
    let state = reduceSession(
      initialSessionState,
      journal('e1', {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-1', name: 'bash', arguments: { command: 'sleep 100' } }],
      }),
    );
    expect(state.entries[0]).toMatchObject({ kind: 'tool', running: true });

    state = reduceSession(
      state,
      journal('e2', {
        role: 'toolResult',
        toolCallId: 'call-1',
        content: [{ type: 'text', text: 'boom' }],
        isError: true,
      }),
    );
    expect(state.entries[0]).toMatchObject({ kind: 'tool', running: false, isError: true, output: 'boom' });
  });

  it('reuses a journalled tool call when its live start arrives later', () => {
    let state = reduceSession(
      initialSessionState,
      journal('e1', {
        role: 'assistant',
        content: [{ type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'README.md' } }],
      }),
    );
    state = reduceSession(state, {
      type: 'tool_execution_start',
      toolCallId: 'call-1',
      toolName: 'read',
      args: { path: 'README.md' },
    });
    state = reduceSession(
      state,
      journal('e2', {
        role: 'toolResult',
        toolCallId: 'call-1',
        content: [{ type: 'text', text: 'summary' }],
        isError: false,
      }),
    );

    expect(state.entries).toHaveLength(1);
    expect(state.entries[0]).toMatchObject({
      kind: 'tool',
      toolCallId: 'call-1',
      output: 'summary',
      running: false,
    });
    expect(state.toolsThisRun).toBe(1);
  });

  it('folds each journal entry once, so a re-attach does not double the transcript', () => {
    const entry = journal('e1', { role: 'user', content: [{ type: 'text', text: 'hello' }] });
    let state = reduceSession(initialSessionState, entry);
    state = reduceSession(state, entry);
    state = reduceSession(state, entry);

    expect(state.entries).toHaveLength(1);
    expect(state.restoredIds).toEqual(['e1']);
  });

  it('leaves the runtime bookkeeping entries alone', () => {
    // A custom entry that is not the mode catalog belongs to some
    // extension and has no place in the transcript.
    const state = reduceSession(initialSessionState, {
      type: 'entry_appended',
      entry: { type: 'custom', id: 'e1', customType: 'someone-elses-state', data: {} },
    });
    expect(state.entries).toHaveLength(0);
    expect(state.restoredIds).toEqual([]);
  });
});

describe('a message the page did not send', () => {
  const journalUser = (id: string, text: string) => ({
    type: 'entry_appended',
    entry: { type: 'message', id, message: { role: 'user', content: [{ type: 'text', text }] } },
  });
  const texts = (state: SessionState) => state.entries.map((entry) => [entry.kind, 'text' in entry ? entry.text : '']);

  it('shows a prompt an extension sent on your behalf, which reaches the page only as a journal entry', () => {
    // Autonomous voice dictates what it heard straight to the agent, so no
    // frame carries the text; without the journal the turn looks like it
    // answered nothing.
    const state = reduceSession(initialSessionState, journalUser('e1', 'what is failing'));
    expect(texts(state)).toEqual([['user', 'what is failing']]);
  });

  it('folds the journal copy of a prompt this page sent into the entry already on screen', () => {
    let state = appendUserPrompt(initialSessionState, 'run the tests');
    expect(texts(state)).toEqual([['user', 'run the tests']]);
    // The hub re-reads the journal at every run boundary, so this arrives for
    // a message the page put up itself.
    state = reduceSession(state, journalUser('e1', 'run the tests'));
    expect(texts(state)).toEqual([['user', 'run the tests']]);
    expect(state.pendingUserEntries).toEqual([]);
  });

  it('settles a queued follow-up into a sent message when the run picks it up', () => {
    let state = appendQueued(initialSessionState, 'and then commit');
    expect(texts(state)).toEqual([['queued', 'and then commit']]);
    state = reduceSession(state, journalUser('e1', 'and then commit'));
    expect(texts(state)).toEqual([['user', 'and then commit']]);
  });

  it('reconciles one prompt per copy, so the same text sent twice shows twice', () => {
    let state = appendUserPrompt(initialSessionState, 'again');
    state = appendUserPrompt(state, 'again');
    state = reduceSession(state, journalUser('e1', 'again'));
    state = reduceSession(state, journalUser('e2', 'again'));
    expect(texts(state)).toEqual([
      ['user', 'again'],
      ['user', 'again'],
    ]);
    expect(state.pendingUserEntries).toEqual([]);
  });
});

describe('paging back through the transcript', () => {
  const journalled = (id: string, text: string) => ({
    type: 'entry_appended',
    entry: { type: 'message', id, message: { role: 'user', content: [{ type: 'text', text }] } },
  });

  it('puts an older window above what the page already holds', () => {
    const live = fold([journalled('e3', 'newest')]);

    const next = prependHistory(live, [journalled('e1', 'oldest'), journalled('e2', 'middle')], 1);

    expect(next.entries.map((entry) => (entry.kind === 'user' ? entry.text : entry.kind))).toEqual([
      'oldest',
      'middle',
      'newest',
    ]);
  });

  it('keys prepended entries apart from the live ones, so a list can measure them', () => {
    const live = fold([journalled('e2', 'newest')]);

    const next = prependHistory(live, [journalled('e1', 'oldest')], 1);

    expect(new Set(next.entries.map((entry) => entry.id)).size).toBe(next.entries.length);
    expect(next.entries[0]?.id.startsWith('h1-')).toBe(true);
  });

  it('ignores a window the page already holds, so a repeated answer cannot double it', () => {
    const live = fold([journalled('e1', 'oldest'), journalled('e2', 'newest')]);

    const next = prependHistory(live, [journalled('e1', 'oldest')], 1);

    expect(next).toBe(live);
  });

  it('remembers what it restored, so the next window knows where it stopped', () => {
    const next = prependHistory(initialSessionState, [journalled('e1', 'oldest')], 1);

    expect(next.restoredIds).toContain('e1');
  });
});

describe('persona identity attribution', () => {
  const identityFrame = (profile: string | null, name?: string, icon?: string) => ({
    type: 'entry_appended',
    entry: {
      type: 'custom',
      id: `identity-${profile}`,
      customType: 'po-profile-identity',
      data: { profile, ...(name === undefined ? {} : { name }), ...(icon === undefined ? {} : { icon }) },
    },
  });

  const journalledAssistant = (id: string, text: string) => ({
    type: 'entry_appended',
    entry: { type: 'message', id, message: { role: 'assistant', content: [{ type: 'text', text }] } },
  });

  it('stamps a streaming message with the persona in force', () => {
    const state = fold([
      identityFrame('rhea', 'Rhea', 'data:image/png;base64,AAAA'),
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hello' } },
    ]);

    expect(assistant(state).identity).toEqual({
      profile: 'rhea',
      name: 'Rhea',
      icon: 'data:image/png;base64,AAAA',
    });
  });

  it('leaves messages written before a switch attributed to the persona that wrote them', () => {
    const state = fold([
      identityFrame('writer', 'Writer'),
      journalledAssistant('a1', 'from the writer'),
      identityFrame('rhea', 'Rhea'),
      journalledAssistant('a2', 'from rhea'),
    ]);

    const assistants = state.entries.filter((entry) => entry.kind === 'assistant');
    expect(assistants).toHaveLength(2);
    expect(assistants[0]).toMatchObject({ text: 'from the writer', identity: { name: 'Writer' } });
    expect(assistants[1]).toMatchObject({ text: 'from rhea', identity: { name: 'Rhea' } });
  });

  it('clears identity for None without changing earlier message attribution', () => {
    const state = fold([
      identityFrame('writer', 'Writer'),
      journalledAssistant('a1', 'with profile'),
      identityFrame(null),
      journalledAssistant('a2', 'without profile'),
    ]);
    const assistants = state.entries.filter((entry) => entry.kind === 'assistant');
    expect(assistants[0]?.identity).toEqual({ profile: 'writer', name: 'Writer' });
    expect(assistants[1]?.identity).toBeNull();
    expect(state.profileIdentity).toBeNull();
  });

  it('carries no identity before any persona is announced', () => {
    const state = fold([journalledAssistant('a1', 'anonymous')]);

    expect(assistant(state).identity).toBeUndefined();
    expect(state.profileIdentity).toBeNull();
  });

  it('accepts a profile that declares no name or icon', () => {
    const state = fold([identityFrame('writer'), journalledAssistant('a1', 'plain')]);

    expect(assistant(state).identity).toEqual({ profile: 'writer' });
  });

  it('ignores an identity entry with no profile', () => {
    const state = fold([
      {
        type: 'entry_appended',
        entry: { type: 'custom', id: 'broken', customType: 'po-profile-identity', data: { name: 'Ghost' } },
      },
    ]);

    expect(state.profileIdentity).toBeNull();
  });
});

describe('agent lock state', () => {
  it('defaults unlocked and follows authoritative state and live updates', () => {
    expect(initialSessionState.agentLocked).toBe(false);
    const locked = fold([{ type: 'response', command: 'get_state', success: true, data: { agentLocked: true } }]);
    expect(locked.agentLocked).toBe(true);
    expect(fold([{ type: 'agent_lock_changed', locked: false }], locked).agentLocked).toBe(false);
    expect(fold([{ type: 'agent_lock_changed', locked: 'no' }], locked).agentLocked).toBe(true);
  });
});

describe('Fast mode state', () => {
  it('defaults off and uses authoritative state and live updates', () => {
    expect(initialSessionState.fastMode).toBe(false);
    const enabled = fold([{ type: 'response', command: 'get_state', success: true, data: { fastMode: true } }]);
    expect(enabled.fastMode).toBe(true);
    expect(fold([{ type: 'fast_mode_changed', enabled: false }], enabled).fastMode).toBe(false);
    expect(fold([{ type: 'response', command: 'get_state', success: true, data: {} }], enabled).fastMode).toBe(false);
  });
  it('does not enable on a setter success or error without state confirmation', () => {
    for (const success of [true, false]) {
      expect(fold([{ type: 'response', command: 'set_fast_mode', success, error: 'unsupported' }]).fastMode).toBe(
        false,
      );
    }
  });
});

it('deduplicates the same submission failure but preserves distinct attempts', () => {
  const error = 'Agent submission failed: faulted: Selection changed while preparing the system prompt';
  const frame = { type: 'error' as const, submissionId: 'one', error };
  const state = fold(
    [frame, { ...frame, error: 'Error: ' + error }, { ...frame, submissionId: 'two' }],
    initialSessionState,
  );
  expect(state.entries.filter((entry) => entry.kind === 'notice')).toHaveLength(2);
});

describe('provider auth expired recovery (S1)', () => {
  it('stamps authExpired on assistant OAuth refresh failure and suppresses duplicate notice CTA in the same turn', () => {
    let state = appendUserPrompt(initialSessionState, 'Hello');
    state = fold(
      [
        {
          type: 'message_end',
          entryId: 'a1',
          message: { role: 'assistant', stopReason: 'error', errorMessage: 'OAuth refresh failed: invalid_grant' },
        },
        {
          type: 'error',
          code: 'provider_auth_expired',
          submissionId: 'sub-1',
          error: 'Agent submission failed: model_error: Provider sign-in expired.',
        },
      ],
      state,
    );
    const assistantEntry = assistant(state);
    expect(assistantEntry.authExpired).toBe(true);
    const noticeIndex = state.entries.findIndex((entry) => entry.kind === 'notice');
    expect(noticeIndex).toBeGreaterThan(-1);
    expect(shouldShowNoticeAuthCta(state.entries, noticeIndex)).toBe(false);
  });

  it('shows notice CTA on unanswered provider_auth_expired without collapsing two distinct failed turns, and keeps generic errors plain', () => {
    let state = appendUserPrompt(initialSessionState, 'Turn 1');
    state = fold(
      [
        {
          type: 'error',
          code: 'provider_auth_expired',
          submissionId: 'sub-1',
          error: 'Provider sign-in expired.',
        },
      ],
      state,
    );
    state = appendUserPrompt(state, 'Turn 2');
    state = fold(
      [
        {
          type: 'error',
          code: 'provider_auth_expired',
          submissionId: 'sub-2',
          error: 'Provider sign-in expired.',
        },
        {
          type: 'error',
          error: 'Generic transient error',
        },
      ],
      state,
    );
    const notices = state.entries
      .map((entry, index) => ({ entry, index }))
      .filter(({ entry }) => entry.kind === 'notice');
    expect(notices).toHaveLength(3);
    expect(shouldShowNoticeAuthCta(state.entries, notices[0]!.index)).toBe(true);
    expect(shouldShowNoticeAuthCta(state.entries, notices[1]!.index)).toBe(true);
    expect(shouldShowNoticeAuthCta(state.entries, notices[2]!.index)).toBe(false);
  });
});

describe('arrival-order-safe transcript identity attribution', () => {
  it('distinguishes markerless, explicit default (null), and profile identities across journal and prependHistory', () => {
    // Markerless journal entry stays undefined (allowing sessionIdentity fallback).
    const markerless = fold([
      {
        type: 'entry_appended',
        entry: {
          type: 'message',
          id: 'm1',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Before any marker' }] },
        },
      },
    ]);
    expect(markerless.transcriptIdentities.m1).toEqual({ kind: 'markerless' });
    expect(assistant(markerless).identity).toBeUndefined();

    // Explicit null marker records default (identity: null), preventing sessionIdentity from overriding it.
    const withDefault = fold(
      [
        {
          type: 'entry_appended',
          entry: { type: 'custom', id: 'id-null', customType: 'po-profile-identity', data: { profile: null } },
        },
        {
          type: 'entry_appended',
          entry: {
            type: 'message',
            id: 'm2',
            message: { role: 'assistant', content: [{ type: 'text', text: 'Default Po reply' }] },
          },
        },
      ],
      markerless,
    );
    expect(withDefault.transcriptIdentities.m2).toEqual({ kind: 'default' });
    const m2 = withDefault.entries.find((e) => e.id === 'm2');
    expect(m2?.kind === 'assistant' ? m2.identity : 'wrong').toBeNull();

    // prependHistory reconciles existing protocol rows in place without duplicating h1-<id> and returns same ref on no-op.
    const protocolFirst = {
      ...initialSessionState,
      entries: [
        {
          kind: 'assistant' as const,
          id: 'p1',
          sourceEntryId: 'e1',
          text: 'Hello',
          thinking: '',
          streaming: false,
        },
      ],
    };
    const historyFrames = [
      {
        type: 'entry_appended',
        entry: {
          type: 'custom',
          id: 'id-rhea',
          customType: 'po-profile-identity',
          data: { profile: 'rhea', name: 'Rhea' },
        },
      },
      {
        type: 'entry_appended',
        entry: {
          type: 'message',
          id: 'e1',
          turnId: 't1',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Hello' }] },
        },
      },
    ];
    const reconciled = prependHistory(protocolFirst, historyFrames, 1);
    expect(reconciled.entries).toHaveLength(1);
    expect(reconciled.entries[0]?.id).toBe('p1');
    expect(reconciled.entries[0]?.turnId).toBe('t1');
    expect(reconciled.entries[0]?.kind === 'assistant' ? reconciled.entries[0].identity : undefined).toEqual({
      profile: 'rhea',
      name: 'Rhea',
    });
    // Second prependHistory with same frames is an exact-reference no-op.
    expect(prependHistory(reconciled, historyFrames, 2)).toBe(reconciled);
  });
});

describe('settings switch history rows', () => {
  const receipt = (id: string, data: Record<string, unknown>, timestamp = 0) => ({
    type: 'custom',
    customType: 'po.settings-switch.v1',
    id,
    timestamp,
    data: { from: { mode: [] }, to: { mode: ['plan'] }, retryable: false, ...data },
  });
  const user = (id: string, timestamp: number) => ({
    type: 'message',
    id,
    timestamp,
    message: { role: 'user', content: id, timestamp },
  });
  const window = (...entries: unknown[]) =>
    foldDurableWindow({
      baseState: initialSessionState,
      previousEntries: [],
      contextEntries: [],
      projections: [],
      records: entries.map((entry) => ({ entry })),
      liveFrames: [],
      atLatest: true,
    });

  it('folds one timestamped row per completed switch at its durable position', () => {
    const state = window(
      user('before', 10),
      receipt('r1', { id: 's1', phase: 'waiting' }, 15),
      receipt('r2', { id: 's1', phase: 'applying' }, 16),
      receipt('r3', { id: 's1', phase: 'complete' }, 20),
      receipt('r4', { id: 's1', phase: 'complete' }, 21),
      receipt('r5', { id: 's2', phase: 'complete', to: {} }, 22),
      receipt('r6', { id: 's3', phase: 'failed' }, 23),
      receipt('r7', { id: 's4', phase: 'failed', resolution: 'dismissed' }, 24),
      receipt('r8', { id: 's5', phase: 'complete', to: { fast: ['true'] } }),
      user('after', 30),
    );
    expect(state.entries.map((entry) => entry.id)).toEqual(['before', 'switch:s1', 'switch:s5', 'after']);
    expect(state.entries[1]).toMatchObject({ kind: 'switch', switchId: 's1', timestamp: 20, sourceEntryId: 'r3' });
    expect(state.entries[2]).not.toHaveProperty('timestamp');
  });

  it('reads the saved data timestamp when the record has none', () => {
    const { timestamp: _omit, ...legacy } = receipt('r1', { id: 's1', phase: 'complete', timestamp: 42 });
    expect(parseCompletedSwitchEntry(legacy)).toMatchObject({ id: 'switch:s1', timestamp: 42 });
  });

  it('adds a live completed receipt once, in time order', () => {
    const state = fold([
      { type: 'entry_appended', entry: receipt('r1', { id: 's1', phase: 'applying' }, 5) },
      { type: 'entry_appended', entry: receipt('r2', { id: 's1', phase: 'complete' }, 5) },
      { type: 'entry_appended', entry: receipt('r3', { id: 's1', phase: 'complete' }, 6) },
    ]);
    expect(state.entries).toEqual([
      expect.objectContaining({ kind: 'switch', id: 'switch:s1', switchId: 's1', timestamp: 5 }),
    ]);
  });
});

describe('proactive wake initiatives', () => {
  const wakeEntry = (
    id: string,
    options: {
      details?: unknown;
      timestamp?: number;
      turnId?: string;
      display?: boolean;
      content?: string;
    } = {},
  ) => ({
    type: 'message',
    id,
    ...(options.timestamp === undefined ? {} : { timestamp: options.timestamp }),
    ...(options.turnId === undefined ? {} : { turnId: options.turnId }),
    message: {
      role: 'custom',
      customType: 'wake-nudge',
      content: options.content ?? 'INTERNAL ACTION: inspect overdue reminders and call tools',
      ...(options.display === undefined ? {} : { display: options.display }),
      ...(options.details === undefined ? {} : { details: options.details }),
    },
  });

  const foldWindow = (
    entries: unknown[],
    previousEntries: typeof initialSessionState.entries = [],
    activityGroupId?: string,
  ) =>
    foldDurableWindow({
      baseState: initialSessionState,
      previousEntries,
      contextEntries: [],
      projections: [],
      records: entries.map((entry) => ({
        entry,
        ...(activityGroupId === undefined ? {} : { activityGroupId }),
      })),
      liveFrames: [],
      atLatest: true,
    });

  it('projects valid live wake initiatives with and without thought and leaks no internal fields', () => {
    const withThought = fold([
      {
        type: 'entry_appended',
        entry: wakeEntry('w1', {
          timestamp: 1000,
          turnId: 'run-1',
          display: true,
          content: 'SECRET_ACTION_INSTRUCTIONS',
          details: {
            origin: 'cron',
            action: 'SECRET_ACTION_DETAIL',
            notice: 'SHOULD_NOT_LEAK_AS_NOTICE',
            initiative: {
              kind: 'wake',
              slot: 'routine',
              origin: 'cron',
              thought: '  Checking on your morning standup prep.  ',
              extra: 'SECRET_EXTRA',
            },
          },
        }),
      },
      {
        type: 'entry_appended',
        entry: wakeEntry('w2', {
          timestamp: 2000,
          turnId: 'run-2',
          details: { initiative: { kind: 'wake', slot: 'reminder' } },
        }),
      },
      {
        type: 'entry_appended',
        entry: wakeEntry('w3', {
          timestamp: 3000,
          turnId: 'run-3',
          details: { initiative: { kind: 'wake', slot: 'self', thought: 'Following up on the build.' } },
        }),
      },
    ]);

    expect(withThought.entries).toEqual([
      {
        kind: 'initiative',
        id: 'w1',
        sourceEntryId: 'w1',
        turnId: 'run-1',
        timestamp: 1000,
        slot: 'routine',
        thought: 'Checking on your morning standup prep.',
      },
      {
        kind: 'initiative',
        id: 'w2',
        sourceEntryId: 'w2',
        turnId: 'run-2',
        timestamp: 2000,
        slot: 'reminder',
      },
      {
        kind: 'initiative',
        id: 'w3',
        sourceEntryId: 'w3',
        turnId: 'run-3',
        timestamp: 3000,
        slot: 'self',
        thought: 'Following up on the build.',
      },
    ]);
    expect(withThought.entries[1]).not.toHaveProperty('thought');
    const serialized = JSON.stringify(withThought.entries);
    expect(serialized).not.toContain('SECRET_ACTION_INSTRUCTIONS');
    expect(serialized).not.toContain('SECRET_ACTION_DETAIL');
    expect(serialized).not.toContain('SHOULD_NOT_LEAK_AS_NOTICE');
    expect(serialized).not.toContain('SECRET_EXTRA');
    expect(serialized).not.toContain('origin');
  });

  it('preserves long plain-text and HTML-like thought strings without mutation', () => {
    const longThought = 'a'.repeat(240);
    const htmlThought = '<script>alert("x")</script> & <b>check</b> status';
    const state = fold([
      {
        type: 'entry_appended',
        entry: wakeEntry('w-long', {
          timestamp: 10,
          details: { initiative: { kind: 'wake', slot: 'self', thought: longThought } },
        }),
      },
      {
        type: 'entry_appended',
        entry: wakeEntry('w-html', {
          timestamp: 20,
          details: { initiative: { kind: 'wake', slot: 'routine', thought: htmlThought } },
        }),
      },
    ]);
    expect(state.entries).toMatchObject([
      { kind: 'initiative', id: 'w-long', sourceEntryId: 'w-long', thought: longThought },
      { kind: 'initiative', id: 'w-html', sourceEntryId: 'w-html', thought: htmlThought },
    ]);
  });

  it('keeps legacy, malformed, display:false, and notice-bearing wake-nudge entries silent', () => {
    const badEntries = [
      wakeEntry('legacy-none'),
      wakeEntry('legacy-notice', { details: { notice: 'Internal wake notice' } }),
      wakeEntry('bad-kind', { details: { initiative: { kind: 'other', slot: 'routine' } } }),
      wakeEntry('bad-slot', { details: { initiative: { kind: 'wake', slot: 'alarm' } } }),
      wakeEntry('bad-thought-type', { details: { initiative: { kind: 'wake', slot: 'self', thought: 42 } } }),
      wakeEntry('empty-thought', { details: { initiative: { kind: 'wake', slot: 'self', thought: '   ' } } }),
      wakeEntry('too-long-thought', {
        details: { initiative: { kind: 'wake', slot: 'self', thought: 'x'.repeat(241) } },
      }),
      wakeEntry('hidden', {
        display: false,
        details: { initiative: { kind: 'wake', slot: 'routine', thought: 'Hidden' } },
      }),
    ];

    const live = fold(badEntries.map((entry) => ({ type: 'entry_appended', entry })));
    const paged = foldWindow(badEntries);
    expect(live.entries).toEqual([]);
    expect(paged.entries).toEqual([]);
  });

  it('matches live projection in foldDurableWindow and reuses unchanged references', () => {
    const records = [
      wakeEntry('w1', {
        timestamp: 500,
        turnId: 't1',
        display: true,
        content: 'INTERNAL_ACTION_NEVER_DISPLAY',
        details: {
          action: 'PRIVATE_ACTION',
          initiative: { kind: 'wake', slot: 'routine', thought: 'Quick check-in.' },
        },
      }),
      wakeEntry('w2', {
        timestamp: 600,
        turnId: 't2',
        details: { initiative: { kind: 'wake', slot: 'reminder' } },
      }),
    ];

    const live = fold(records.map((entry) => ({ type: 'entry_appended', entry })));
    const paged = foldWindow(records);
    expect(paged.entries).toEqual(live.entries);

    const withGroup = foldWindow(records, [], 'grp-1');
    expect(withGroup.entries[0]).toMatchObject({ kind: 'initiative', activityGroupId: 'grp-1' });

    const reused = foldWindow(records, paged.entries);
    expect(reused.entries[0]).toBe(paged.entries[0]);
    expect(reused.entries[1]).toBe(paged.entries[1]);

    const changed = foldWindow(
      [
        wakeEntry('w1', {
          timestamp: 500,
          turnId: 't1',
          details: { initiative: { kind: 'wake', slot: 'routine', thought: 'Updated check-in.' } },
        }),
      ],
      paged.entries,
    );
    expect(changed.entries[0]).not.toBe(paged.entries[0]);
    expect(changed.entries[0]).toMatchObject({ thought: 'Updated check-in.' });
  });
});
