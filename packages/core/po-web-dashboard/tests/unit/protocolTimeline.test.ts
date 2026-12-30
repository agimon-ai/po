import type { TranscriptItem, UserTranscriptItem } from '@agimon-ai/po-core/sessionProtocol';
import { describe, expect, it } from 'vitest';

import { toQueuedEntries, toTimelineEntries } from '../../src/web/lib/protocolTimeline';

const MODEL = { provider: 'anthropic', id: 'opus' };

describe('protocol transcript projection', () => {
  it('renders a user message as its text', () => {
    const items: TranscriptItem[] = [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'do the thing' }], timestamp: 1 },
    ];

    expect(toTimelineEntries(items)).toEqual([{ kind: 'user', id: 'u1', text: 'do the thing', timestamp: 1 }]);
  });

  it('retains supported user images and drops image content with unsupported MIME types', () => {
    const items: TranscriptItem[] = [
      {
        id: 'u1',
        role: 'user',
        content: [
          { type: 'text', text: 'review this' },
          { type: 'image', data: 'cG5n', mimeType: 'image/png' },
          { type: 'image', data: 'c3Zn', mimeType: 'image/svg+xml' },
        ],
        timestamp: 1,
      },
    ];

    expect(toTimelineEntries(items)).toEqual([
      {
        kind: 'user',
        id: 'u1',
        text: 'review this',
        timestamp: 1,
        images: [{ data: 'cG5n', mimeType: 'image/png' }],
      },
    ]);
  });

  it('splits assistant text from its thinking and reports streaming', () => {
    const items: TranscriptItem[] = [
      {
        id: 'a1',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'weighing it' },
          { type: 'text', text: 'here is why' },
        ],
        model: MODEL,
        status: 'streaming',
        timestamp: 2,
      },
    ];

    expect(toTimelineEntries(items)).toEqual([
      { kind: 'assistant', id: 'a1', text: 'here is why', thinking: 'weighing it', streaming: true, timestamp: 2 },
    ]);
  });

  it('marks a settled assistant message as no longer streaming', () => {
    const items: TranscriptItem[] = [
      {
        id: 'a1',
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        model: MODEL,
        status: 'complete',
        stopReason: 'stop',
        timestamp: 2,
      },
    ];

    expect(toTimelineEntries(items)[0]).toMatchObject({ streaming: false, text: 'done' });
  });

  it.each(['', 'partial response'])('retains a safe provider failure on live projection and reload (%j)', (text) => {
    const failed: TranscriptItem = {
      id: 'failed-model',
      role: 'assistant',
      content: text ? [{ type: 'text', text }] : [],
      model: MODEL,
      status: 'error',
      stopReason: 'error',
      errorMessage: 'Authorization: Bearer secret-fixture',
      timestamp: 2,
    };
    const projected = toTimelineEntries([failed]);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({
      id: 'failed-model',
      streaming: false,
      text: [text, 'The model could not complete this response. Check the provider connection and try again.']
        .filter(Boolean)
        .join('\n\n'),
    });
    expect(toTimelineEntries([failed])[0]).toBe(projected[0]);
    expect(toTimelineEntries([structuredClone(failed)])).toEqual(projected);
    expect(JSON.stringify(projected)).not.toContain('secret-fixture');
    expect(
      toTimelineEntries([
        { ...failed, status: 'complete', stopReason: 'stop', content: [{ type: 'text', text: 'recovered' }] },
      ])[0],
    ).toMatchObject({ text: 'recovered' });
  });

  it('projects a terminal overflow safely but not a rejected attempt or a blank completion', () => {
    const overflow: TranscriptItem = {
      role: 'assistant',
      id: 'rejected',
      timestamp: 1,
      model: MODEL,
      status: 'error',
      content: [],
      errorMessage: 'Antigravity prompt is too long. Run /compact. Bearer secret-fixture',
    };
    const resumed: TranscriptItem = {
      role: 'assistant',
      id: 'answer',
      timestamp: 2,
      model: MODEL,
      status: 'complete',
      content: [{ type: 'text', text: 'done' }],
    };
    const terminal = toTimelineEntries([overflow]);
    expect(terminal[0]).toMatchObject({
      text: 'Antigravity prompt is too long. Automatic compaction could not make it fit.',
    });
    expect(JSON.stringify(terminal)).not.toMatch(/secret-fixture|\/compact/);
    const recovered = [overflow, resumed];
    expect(toTimelineEntries(recovered)).toEqual(toTimelineEntries([resumed]));
    expect(toTimelineEntries(structuredClone(recovered))).toEqual(toTimelineEntries([resumed]));
    expect(toTimelineEntries([{ ...resumed, content: [] }])).toEqual([]);
    expect(
      toTimelineEntries([overflow, { role: 'user', id: 'next', timestamp: 2, content: [] }, resumed]),
    ).toHaveLength(3);
  });

  it('hands a tool call its arguments and details so the owning plugin can render it', () => {
    const items: TranscriptItem[] = [
      {
        id: 't1',
        role: 'tool',
        toolCallId: 't1',
        toolName: 'read',
        input: { path: '/a.ts' },
        content: [{ type: 'text', text: 'file body' }],
        details: { anchors: ['5#abc'] },
        status: 'complete',
        isError: false,
        timestamp: 3,
      },
    ];

    expect(toTimelineEntries(items)[0]).toEqual({
      kind: 'tool',
      id: 't1',
      toolCallId: 't1',
      name: 'read',
      args: { path: '/a.ts' },
      // The summary is what the collapsed card shows.
      argSummary: '/a.ts',
      result: { content: [{ type: 'text', text: 'file body' }], details: { anchors: ['5#abc'] } },
      output: 'file body',
      isError: false,
      running: false,
      timestamp: 3,
    });
  });

  it('shows a running tool with no result yet', () => {
    const items: TranscriptItem[] = [
      {
        id: 't1',
        role: 'tool',
        toolCallId: 't1',
        toolName: 'bash',
        input: { command: 'ls' },
        content: [],
        status: 'running',
        isError: false,
        timestamp: 3,
      },
    ];

    expect(toTimelineEntries(items)[0]).toMatchObject({ running: true, result: null, argSummary: 'ls' });
  });

  it('carries a tool failure through as an error', () => {
    const items: TranscriptItem[] = [
      {
        id: 't1',
        role: 'tool',
        toolCallId: 't1',
        toolName: 'bash',
        input: {},
        content: [{ type: 'text', text: 'exit 1' }],
        status: 'error',
        isError: true,
        timestamp: 3,
      },
    ];

    expect(toTimelineEntries(items)[0]).toMatchObject({ isError: true, running: false, output: 'exit 1' });
  });

  it('keeps the transcript in the order the server published it', () => {
    const items: TranscriptItem[] = [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'go' }], timestamp: 1 },
      {
        id: 'a1',
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        model: MODEL,
        status: 'complete',
        stopReason: 'stop',
        timestamp: 2,
      },
    ];

    expect(toTimelineEntries(items).map((entry) => entry.kind)).toEqual(['user', 'assistant']);
  });

  it('reuses a projection while the protocol item is unchanged', () => {
    const item: UserTranscriptItem = {
      id: 'u1',
      role: 'user',
      content: [{ type: 'text', text: 'keep this settled row' }],
      timestamp: 1,
    };

    const first = toTimelineEntries([item])[0];
    expect(toTimelineEntries([item])[0]).toBe(first);

    const updated: UserTranscriptItem = { ...item, content: [{ type: 'text', text: 'replace changed rows' }] };
    expect(toTimelineEntries([updated])[0]).not.toBe(first);
  });

  it('projects the authoritative protocol queue with its text and images', () => {
    const queue: UserTranscriptItem[] = [
      {
        id: 'queued-1',
        role: 'user',
        content: [
          { type: 'text', text: 'run the release checks' },
          { type: 'image', data: 'cG5n', mimeType: 'image/png' },
        ],
        timestamp: 3,
      },
    ];

    expect(toQueuedEntries(queue)).toEqual([
      {
        kind: 'queued',
        id: 'queued-1',
        text: 'run the release checks',
        delivery: 'steer',
        images: [{ data: 'cG5n', mimeType: 'image/png' }],
      },
    ]);
  });
});
