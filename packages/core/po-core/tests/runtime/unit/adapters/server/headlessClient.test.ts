import { Type } from 'typebox';
import { Check } from 'typebox/value';
import { describe, expect, it, vi } from 'vitest';

import { createHeadlessClient } from '../../../../../src/services/headlessClient';

function setup() {
  const frames: Record<string, unknown>[] = [];
  const appendCustomEntry = vi.fn(async (_type: string, _data: unknown) => {});
  const bridge = createHeadlessClient({ emitFrame: (frame) => frames.push(frame), appendCustomEntry });
  const requests = () => frames.filter((frame) => frame.type === 'extension_ui_request');
  return { ...bridge, frames, requests, appendCustomEntry };
}

describe('headless client bridge', () => {
  it('keeps journal data v1-compatible and hands off localization even after append resolves', async () => {
    // Independent old-client contract, deliberately without the new request-only metadata.
    const v1 = Type.Object(
      {
        version: Type.Literal(1),
        title: Type.String(),
        subtitle: Type.String(),
        body: Type.String(),
        level: Type.Union([Type.Literal('info'), Type.Literal('warning'), Type.Literal('error')]),
        attention: Type.Optional(Type.Literal(true)),
        timestamp: Type.Optional(Type.Number()),
        ref: Type.Optional(Type.Object({ kind: Type.String(), id: Type.String() }, { additionalProperties: false })),
      },
      { additionalProperties: false },
    );
    const bridge = setup();
    const ref = { kind: 'approval', id: 'a1' };
    const localization = { title: { key: 'approval.notice.title', fallback: 'Approval needed' } };
    await bridge.client.notify({ title: '审批', body: 'Calendar request', attention: true, ref, localization });
    const data = bridge.appendCustomEntry.mock.calls[0]?.[1];
    expect(Check(v1, data)).toBe(true);
    expect(JSON.stringify(data)).not.toContain('localization');
    // The durable watcher can emit the frame later, not inside appendCustomEntry.
    await Promise.resolve();
    expect(bridge.takeNotificationLocalization(ref)).toEqual(localization);
    expect(bridge.takeNotificationLocalization(ref)).toBeUndefined();
    bridge.dispose();
  });

  it('cleans the bounded handoff on append failure, expiry and disposal', async () => {
    const bridge = setup();
    const ref = { kind: 'approval', id: 'a1' };
    const localization = { title: { key: 'approval.notice.title', fallback: 'Approval needed' } };
    bridge.appendCustomEntry.mockRejectedValueOnce(new Error('failed'));
    await bridge.client.notify({ body: 'x', ref, localization });
    expect(bridge.takeNotificationLocalization(ref)).toBeUndefined();
    await bridge.client.notify({ body: 'x', ref, localization });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 30_001);
    expect(bridge.takeNotificationLocalization(ref)).toBeUndefined();
    clock.mockRestore();
    await bridge.client.notify({ body: 'x', ref, localization });
    bridge.dispose();
    expect(bridge.takeNotificationLocalization(ref)).toBeUndefined();
  });

  it('caps live handoffs and refuses ambiguous concurrent reference reuse', async () => {
    const bridge = setup();
    const localization = { title: { key: 'approval.notice.title', fallback: 'Approval needed' } };
    for (let i = 0; i < 65; i++)
      await bridge.client.notify({ body: 'x', ref: { kind: 'approval', id: String(i) }, localization });
    expect(bridge.takeNotificationLocalization({ kind: 'approval', id: '64' })).toBeUndefined();
    expect(bridge.takeNotificationLocalization({ kind: 'approval', id: '0' })).toEqual(localization);
    await bridge.client.notify({ body: 'x', ref: { kind: 'approval', id: '1' }, localization });
    expect(bridge.takeNotificationLocalization({ kind: 'approval', id: '1' })).toBeUndefined();
    bridge.dispose();
  });

  it('answers only current feedback and rejects stale, unknown and queued responses', async () => {
    const bridge = setup();
    const approval = bridge.client.request({ kind: 'confirm', purpose: 'feedback', title: 'Approval' });
    const feedback = bridge.client.request({
      kind: 'select',
      purpose: 'feedback',
      title: 'Database',
      message: 'Pick one',
      options: [{ label: 'Postgres', value: 'pg' }],
    });
    const approvalId = bridge.requests()[0]!.id as string;
    expect(bridge.client.pendingFeedback?.()).toBeUndefined();
    expect(bridge.client.answerFeedback?.(approvalId, 'yes')).toBe(false);
    expect(bridge.receive({ type: 'extension_ui_response', id: 'missing', value: 'no' })).toBe(false);
    expect(bridge.receive({ type: 'extension_ui_response' })).toBe(false);
    bridge.receive({ type: 'extension_ui_response', id: approvalId, confirmed: true });
    await expect(approval).resolves.toBe(true);
    const current = bridge.client.pendingFeedback?.();
    expect(current).toEqual({
      id: bridge.requests()[1]!.id,
      kind: 'select',
      title: 'Database',
      message: 'Pick one',
      labels: ['Postgres'],
    });
    expect(bridge.requests()[1]).toMatchObject({ purpose: 'feedback' });
    current!.labels!.push('mutated');
    expect(bridge.client.pendingFeedback?.()?.labels).toEqual(['Postgres']);
    expect(bridge.client.answerFeedback?.('missing', 'Postgres')).toBe(false);
    expect(bridge.client.answerFeedback?.(current!.id, 'Postgres')).toBe(true);
    await expect(feedback).resolves.toBe('pg');
    expect(bridge.client.answerFeedback?.(current!.id, 'Postgres')).toBe(false);
    expect(bridge.receive({ type: 'extension_ui_response', id: current!.id, value: 'Postgres' })).toBe(false);
    expect(bridge.client.pendingFeedback?.()).toBeUndefined();
    bridge.dispose();
  });

  it('excludes unmarked questions and clears cancelled feedback', async () => {
    const bridge = setup();
    const unmarked = bridge.client.request({ kind: 'input', title: 'Approval detail' });
    const id = bridge.requests()[0]!.id as string;
    expect(bridge.client.pendingFeedback?.()).toBeUndefined();
    expect(bridge.client.answerFeedback?.(id, 'no')).toBe(false);
    bridge.receive({ type: 'extension_ui_response', id, cancelled: true });
    await unmarked;
    const abort = new AbortController();
    const cancelled = bridge.client.request({ kind: 'input', purpose: 'feedback', title: 'Text' }, abort.signal);
    const stale = bridge.client.pendingFeedback?.()!.id;
    abort.abort();
    await cancelled;
    expect(bridge.client.answerFeedback?.(stale!, 'late')).toBe(false);
    const input = bridge.client.request({ kind: 'input', purpose: 'feedback', title: 'Text' });
    const inputId = bridge.client.pendingFeedback?.()?.id;
    expect(inputId).toBeDefined();
    expect(bridge.client.answerFeedback?.(inputId!, 'answer')).toBe(true);
    await expect(input).resolves.toBe('answer');
    bridge.dispose();
  });

  it('replays only the latest status per key, including explicit clears', () => {
    const bridge = setup();
    bridge.client.setStatus('runner', 'Starting');
    bridge.client.setStatus('mode', 'Planning');
    bridge.client.setStatus('runner', 'Working');
    bridge.client.setStatus('mode', undefined);
    bridge.client.setStatus('empty', undefined);
    const replayed: Record<string, unknown>[] = [];
    bridge.replay((frame) => replayed.push(frame));
    expect(replayed).toEqual([
      { type: 'extension_ui_request', method: 'setStatus', statusKey: 'runner', statusText: 'Working' },
      { type: 'extension_ui_request', method: 'setStatus', statusKey: 'mode', statusText: undefined },
      { type: 'extension_ui_request', method: 'setStatus', statusKey: 'empty', statusText: undefined },
    ]);
    expect(bridge.frames).toHaveLength(5);
    bridge.dispose();
  });

  it('does not re-emit an unchanged status, so a poller cannot churn the hub', () => {
    const bridge = setup();
    bridge.client.setStatus('runner', 'Runners 1');
    bridge.client.setStatus('runner', 'Runners 1');
    bridge.client.setStatus('runner', undefined);
    bridge.client.setStatus('runner', undefined);
    bridge.client.setStatus('runner', 'Runners 1');
    expect(bridge.frames.map((frame) => frame.statusText)).toEqual(['Runners 1', undefined, 'Runners 1']);
    bridge.dispose();
  });
  it('replays statuses before the visible dialog without replaying queued or answered dialogs', async () => {
    const bridge = setup();
    const first = bridge.client.request({ kind: 'confirm', title: 'First' });
    const second = bridge.client.request({ kind: 'confirm', title: 'Second' });
    bridge.client.setStatus('runner', 'Working');
    const replayed: Record<string, unknown>[] = [];
    bridge.replay((frame) => replayed.push(frame));
    expect(replayed).toEqual([bridge.frames[1], bridge.frames[0]]);
    bridge.receive({ type: 'extension_ui_response', id: bridge.frames[0]!.id, confirmed: true });
    await expect(first).resolves.toBe(true);
    replayed.length = 0;
    bridge.replay((frame) => replayed.push(frame));
    expect(replayed).toEqual([bridge.frames[1], bridge.frames[3]]);
    bridge.receive({ type: 'extension_ui_response', id: bridge.frames[3]!.id, confirmed: false });
    await expect(second).resolves.toBe(false);
    replayed.length = 0;
    bridge.replay((frame) => replayed.push(frame));
    expect(replayed).toEqual([bridge.frames[1]]);
    bridge.dispose();
  });

  it('clears cached statuses on disposal and does not cache late updates', () => {
    const bridge = setup();
    bridge.client.setStatus('runner', 'Working');
    bridge.client.setStatus('mode', undefined);
    bridge.dispose();
    bridge.client.setStatus('runner', 'Late');
    const replayed = vi.fn();
    bridge.replay(replayed);
    expect(replayed).not.toHaveBeenCalled();
    expect(bridge.frames).toHaveLength(2);
  });
  it('serializes dialogs and maps displayed labels to caller values', async () => {
    const bridge = setup();
    const first = bridge.client.request({ kind: 'select', title: 'Pick', options: [{ label: 'Yes', value: 'yes' }] });
    const second = bridge.client.request({ kind: 'confirm', title: 'Continue?' });
    expect(bridge.requests()).toHaveLength(1);
    const id = bridge.requests()[0]!.id;
    expect(bridge.receive({ type: 'extension_ui_response', id, value: 'Yes' })).toBe(true);
    await expect(first).resolves.toBe('yes');
    expect(bridge.requests()).toHaveLength(2);
    expect(bridge.frames[1]).toEqual({ type: 'extension_ui_answered', id });
    bridge.receive({ type: 'extension_ui_response', id: bridge.requests()[1]!.id, confirmed: false });
    await expect(second).resolves.toBe(false);
    bridge.dispose();
  });
  it('sends option descriptions and icons beside the labels only when some option has one', async () => {
    const bridge = setup();
    const described = bridge.client.request({
      kind: 'select',
      title: 'Profile',
      options: [
        { label: 'None', value: '' },
        {
          label: 'Anouk Vos',
          value: 'anouk',
          description: 'Video & visual concepts',
          icon: 'data:image/png;base64,AA==',
        },
      ],
    });
    expect(bridge.requests()[0]).toMatchObject({
      options: ['None', 'Anouk Vos'],
      descriptions: ['', 'Video & visual concepts'],
      icons: ['', 'data:image/png;base64,AA=='],
    });
    bridge.receive({ type: 'extension_ui_response', id: bridge.requests()[0]!.id, value: 'Anouk Vos' });
    await expect(described).resolves.toBe('anouk');
    const plain = bridge.client.request({ kind: 'select', title: 'Pick', options: [{ label: 'Yes', value: 'yes' }] });
    expect(bridge.requests()[1]).not.toHaveProperty('descriptions');
    expect(bridge.requests()[1]).not.toHaveProperty('icons');
    bridge.dispose();
    await expect(plain).rejects.toThrow('Headless client is closed');
  });
  it('answers only the head approval once and never allows Voice to answer human approvals', async () => {
    const bridge = setup();
    const options = [
      { label: 'Approve', value: 'approved' },
      { label: 'Deny', value: 'denied' },
    ];
    const approval = {
      id: 'ask',
      toolCallId: 'call',
      operation: { kind: 'tool' as const, name: 'send' },
      requirement: 'ask' as const,
      title: 'Send',
      summary: '',
    };
    const first = bridge.client.request({ kind: 'select', title: 'Send', options, approval, purpose: 'feedback' });
    const second = bridge.client.request({
      kind: 'select',
      title: 'Human',
      options,
      approval: { ...approval, id: 'human', requirement: 'human' },
    });
    expect(bridge.client.pendingFeedback?.()).toBeUndefined();
    expect(bridge.client.answerApproval?.('human', 'approved', 'voice')).toBe(false);
    expect(bridge.client.answerApproval?.('wrong-session-id', 'approved', 'voice')).toBe(false);
    expect(bridge.client.pendingApproval?.()?.id).toBe('ask');
    expect(bridge.client.answerApproval?.('ask', 'approved', 'voice')).toBe(true);
    expect(bridge.client.answerApproval?.('ask', 'denied', 'app')).toBe(false);
    await expect(first).resolves.toBe('approved');
    expect(bridge.client.answerApproval?.('human', 'approved', 'voice')).toBe(false);
    expect(bridge.client.answerApproval?.('human', 'denied', 'app')).toBe(true);
    await expect(second).resolves.toBe('denied');
    expect(bridge.client.pendingApproval?.()).toBeUndefined();
    const abort = new AbortController();
    const third = bridge.client.request({ kind: 'select', title: 'Send', options, approval }, abort.signal);
    abort.abort();
    expect(bridge.client.answerApproval?.('ask', 'approved', 'voice')).toBe(false);
    await third;
    bridge.dispose();
  });

  it('forwards only the parsed approval envelope and refuses a malformed one or one on another kind', async () => {
    const bridge = setup();
    const approval = {
      id: 'approval-1',
      toolCallId: 'call-1',
      operation: { kind: 'tool' as const, name: 'send' },
      requirement: 'ask' as const,
      title: 'Send',
      summary: 'to ann',
    };
    const options = [
      { label: 'Approve', value: 'approved' },
      { label: 'Deny', value: 'denied' },
    ];
    const asked = bridge.client.request({
      kind: 'select',
      title: 'Send',
      options,
      approval: { ...approval, raw: 'secret' } as typeof approval,
    });
    expect(bridge.requests()[0]!.approval).toEqual(approval);
    bridge.receive({ type: 'extension_ui_response', id: bridge.requests()[0]!.id, value: 'Approve' });
    await expect(asked).resolves.toBe('approved');
    await expect(
      bridge.client.request({ kind: 'select', title: 'x', options, approval: { ...approval, title: '' } }),
    ).rejects.toThrow('Invalid approval request');
    await expect(bridge.client.request({ kind: 'confirm', title: 'x', approval })).rejects.toThrow(
      'Invalid approval request',
    );
    expect(bridge.requests()).toHaveLength(1);
    bridge.dispose();
  });
  it('preserves whole-questionnaire envelopes and rejects malformed confirm responses', async () => {
    const bridge = setup();
    const envelope = '{"answers":[]}';
    const question = bridge.client.request({ kind: 'select', title: 'Pick', options: [{ label: 'A', value: 'a' }] });
    bridge.receive({ type: 'extension_ui_response', id: bridge.requests()[0]!.id, value: envelope });
    await expect(question).resolves.toBe(envelope);
    const confirm = bridge.client.request({ kind: 'confirm', title: 'Confirm' });
    const id = bridge.requests()[1]!.id;
    bridge.receive({ type: 'extension_ui_response', id, confirmed: 'yes' });
    expect(bridge.frames.filter((frame) => frame.type === 'extension_ui_answered')).toHaveLength(1);
    bridge.receive({ type: 'extension_ui_response', id, cancelled: true });
    await expect(confirm).resolves.toBeUndefined();
    bridge.dispose();
  });

  it('cancels queued and visible requests without opening a cancelled dialog', async () => {
    const bridge = setup();
    const visible = new AbortController();
    const queued = new AbortController();
    const first = bridge.client.request({ kind: 'input', title: 'First' }, visible.signal);
    const second = bridge.client.request({ kind: 'input', title: 'Second' }, queued.signal);
    queued.abort();
    await expect(second).resolves.toBeUndefined();
    expect(bridge.requests()).toHaveLength(1);
    visible.abort();
    await expect(first).resolves.toBeUndefined();
    expect(bridge.frames.at(-1)).toEqual({ type: 'extension_ui_answered', id: bridge.requests()[0]!.id });
    bridge.dispose();
  });

  it('persists normalized notifications, emits statuses and rejects work after disposal', async () => {
    const bridge = setup();
    await bridge.client.notify({ body: 'hello\nworld', level: 'warning' });
    expect(bridge.appendCustomEntry).toHaveBeenCalledWith('po-notification', {
      version: 1,
      title: '',
      subtitle: '',
      body: 'hello world',
      level: 'warning',
      // The journal record has no clock; the transcript orders the notice by this.
      timestamp: expect.any(Number),
    });
    bridge.client.setStatus('runner', 'Working');
    expect(bridge.frames[0]).toMatchObject({ method: 'setStatus', statusKey: 'runner', statusText: 'Working' });
    const first = bridge.client.request({ kind: 'input', title: 'First', multiline: true, initialValue: 'draft' });
    const second = bridge.client.request({ kind: 'input', title: 'Second' });
    const checks = [expect(first).rejects.toThrow('closed'), expect(second).rejects.toThrow('closed')];
    bridge.dispose();
    bridge.dispose();
    await Promise.all(checks);
    expect(bridge.requests().filter((frame) => frame.method === 'editor')).toEqual([
      expect.objectContaining({ title: 'First', prefill: 'draft' }),
    ]);
    await expect(bridge.client.request({ kind: 'input', title: 'After close' })).rejects.toThrow('closed');
  });

  it('delivers a notification live instead of rejecting when the journal refuses it', async () => {
    const bridge = setup();
    bridge.appendCustomEntry.mockRejectedValueOnce(new Error('Direct harness writes are quarantined'));
    await expect(bridge.client.notify({ body: 'turn failed', level: 'error' })).resolves.toBeUndefined();
    expect(bridge.frames).toEqual([
      {
        type: 'error',
        code: 'notification_undelivered',
        error: 'turn failed (not saved to history: Direct harness writes are quarantined)',
      },
    ]);
  });
  it('ignores notifications after disposal without writing or emitting', async () => {
    const bridge = setup();
    bridge.dispose();
    bridge.dispose();
    await expect(bridge.client.notify({ body: 'late failure', level: 'error' })).resolves.toBeUndefined();
    expect(bridge.appendCustomEntry).not.toHaveBeenCalled();
    expect(bridge.frames).toEqual([]);
  });

  it('ignores a status update after disposal, as a package clears its status while it unwinds', () => {
    const bridge = setup();
    bridge.dispose();
    expect(() => bridge.client.setStatus('runner', undefined)).not.toThrow();
    expect(bridge.frames).toEqual([]);
  });

  it.each(['resolve', 'reject'] as const)('does not redeliver an append that %s after disposal', async (outcome) => {
    const bridge = setup();
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    bridge.appendCustomEntry.mockReturnValueOnce(
      new Promise<void>((yes, no) => {
        resolve = yes;
        reject = no;
      }),
    );
    const notification = bridge.client.notify({ body: 'pending failure', level: 'error' });
    bridge.dispose();
    if (outcome === 'resolve') resolve();
    else reject(new Error('journal closed'));
    await expect(notification).resolves.toBeUndefined();
    expect(bridge.appendCustomEntry).toHaveBeenCalledOnce();
    expect(bridge.frames).toEqual([]);
  });

  it('still rejects invalid notifications while live', async () => {
    const bridge = setup();
    await expect(bridge.client.notify({ body: '', level: 'error' })).rejects.toThrow('Invalid notification request');
    expect(bridge.appendCustomEntry).not.toHaveBeenCalled();
    bridge.dispose();
  });
});

it('emits a distinct append request for native dictation and rejects it after disposal', () => {
  const bridge = setup();
  bridge.client.appendComposerText?.('dictated text');
  expect(bridge.requests()).toEqual([
    { type: 'extension_ui_request', method: 'append_composer_text', id: expect.any(String), text: 'dictated text' },
  ]);
  bridge.dispose();
  expect(() => bridge.client.appendComposerText?.('late text')).toThrow('closed');
});
