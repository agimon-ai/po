import { describe, expect, it } from 'vitest';

import { createSessionPresentation } from '../../../../../src/services/sessionPresentation';

describe('session presentation replay', () => {
  it('retains the current model and thinking after transient events have been evicted', () => {
    const projection = createSessionPresentation();
    projection.record({
      type: 'response',
      command: 'get_state',
      success: true,
      data: { model: { id: 'planner', provider: 'test' } },
    });
    const restored = {
      type: 'response',
      command: 'get_state',
      success: true,
      data: { model: { id: 'chat', provider: 'test' } },
    };
    projection.record(restored);
    projection.record({ type: 'thinking_level_changed', level: 'medium' });
    let state;
    for (let index = 0; index < 100; index++) state = projection.record({ type: 'agent_settled' });
    expect(state?.projections.map((event) => event.frame)).toEqual([
      restored,
      { type: 'thinking_level_changed', level: 'medium' },
    ]);
  });
  it('keeps current statuses and unresolved dialogs when the event ring wraps', () => {
    const projection = createSessionPresentation();
    projection.record({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'mode', statusText: 'active' });
    projection.record({ type: 'extension_ui_request', method: 'confirm', id: 'kept', title: 'Keep?' });
    projection.record({ type: 'extension_ui_request', method: 'confirm', id: 'answered', title: 'Done?' });
    projection.record({ type: 'extension_ui_answered', id: 'answered' });
    for (let index = 0; index < 1100; index++) projection.record({ type: 'agent_settled' });
    const state = projection.record({
      type: 'extension_ui_request',
      method: 'setWidget',
      widgetKey: 'task',
      lines: ['running'],
    });
    expect(state?.dropped).toBeGreaterThan(0);
    expect(state?.events).toHaveLength(64);
    expect(state?.projections.map((event) => event.frame)).toEqual([
      expect.objectContaining({ statusKey: 'mode' }),
      expect.objectContaining({ id: 'kept' }),
      expect.objectContaining({ widgetKey: 'task' }),
    ]);
    expect(projection.record({ type: 'message_update', text: 'transcript-only' })).toBeUndefined();
    expect(projection.record({ type: 'response', command: 'get_entries', data: { entries: [] } })).toBeUndefined();
    expect(
      projection.record({
        type: 'response',
        command: 'get_available_models',
        data: { models: [{ apiKey: 'private' }] },
      }),
    ).toBeUndefined();
  });

  it('leaves streaming partials to live and keeps the frames around them', () => {
    const projection = createSessionPresentation();
    projection.record({ type: 'message_start', message: { role: 'assistant', content: [] } });
    expect(
      projection.record({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } }),
    ).toBeUndefined();
    expect(
      projection.record({ type: 'tool_execution_update', toolCallId: 'call-1', partialResult: {} }),
    ).toBeUndefined();
    const state = projection.record({ type: 'message_end', message: { role: 'assistant', content: [] } });
    expect(state?.events.map((event) => event.frame.type)).toEqual(['message_start', 'message_end']);
    expect(state?.revision).toBe(2);
  });
  it('invalidates abandoned branch events while preserving live non-journal projections', () => {
    const projection = createSessionPresentation();
    projection.record({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'mode', statusText: 'active' });
    const previous = projection.record({
      type: 'entry_appended',
      entry: { type: 'custom', customType: 'branch', data: 'old' },
    });
    const reset = projection.resetCustomEntries();
    expect(reset.resetRevision).toBeGreaterThan(previous!.revision);
    expect(reset.events).toEqual([]);
    expect(reset.projections.map((event) => event.frame)).toEqual([expect.objectContaining({ statusKey: 'mode' })]);
    const restored = projection.record({
      type: 'entry_appended',
      entry: { type: 'custom', customType: 'branch', data: 'new' },
    });
    expect(restored?.resetRevision).toBe(reset.resetRevision);
    expect(JSON.stringify(restored)).not.toContain('old');
  });
  it('streams switch receipts live without pinning them as custom projections', () => {
    const projection = createSessionPresentation();
    const status = {
      type: 'settings_switch',
      status: { id: 's1', phase: 'complete', from: {}, to: { mode: ['plan'] } },
    };
    projection.record(status);
    const receipt = {
      type: 'entry_appended',
      entry: {
        type: 'custom',
        customType: 'po.settings-switch.v1',
        data: { id: 's1', phase: 'complete', timestamp: 5 },
      },
    };
    const state = projection.record(receipt);
    expect(state?.events.map((event) => event.frame)).toEqual([status, receipt]);
    expect(state?.projections.map((event) => event.frame)).toEqual([status]);
  });
  it('drops internal journal payloads before they evict statuses or advance the revision', () => {
    const projection = createSessionPresentation();
    const status = {
      type: 'extension_ui_request',
      method: 'setStatus',
      statusKey: 'po-preset',
      statusText: '[copilot]',
    };
    projection.record(status);
    for (const [customType, size] of [
      ['po-autocompact-state', 7 * 1024 * 1024],
      ['po-hook', 2.5 * 1024 * 1024],
    ] as const) {
      expect(
        projection.record({ type: 'entry_appended', entry: { type: 'custom', customType, data: 'x'.repeat(size) } }),
      ).toBeUndefined();
    }
    const state = projection.record({ type: 'agent_settled' });
    expect(state?.revision).toBe(2);
    expect(state?.projections.map((event) => event.frame)).toEqual([status]);
    expect(state?.events).toHaveLength(2);
  });

  it('counts dual occurrences under one combined budget, pins agent/dialog, reserves ring+projection for dialogs, and fails closed on oversize dialogs', () => {
    const projection = createSessionPresentation({ maxBytes: 1200 });
    projection.record({
      type: 'response',
      command: 'get_state',
      success: true,
      data: { model: { id: 'm1', provider: 'p1' } },
    });
    // Fill near budget with statuses and non-keyed events
    for (let i = 0; i < 6; i += 1) {
      projection.record({
        type: 'extension_ui_request',
        method: 'setStatus',
        statusKey: `k${i}`,
        statusText: 'x'.repeat(80),
      });
    }
    expect(projection.metrics().totalBytes).toBeLessThanOrEqual(1200);

    // Admit a dialog when nearly full: must appear in BOTH events and projections, while agent:model stays pinned
    const afterDialog = projection.record({
      type: 'extension_ui_request',
      method: 'confirm',
      id: 'dlg-1',
      title: 'Approve?',
    });
    expect(afterDialog?.events.some((e) => e.frame.id === 'dlg-1')).toBe(true);
    expect(afterDialog?.projections.some((e) => e.frame.id === 'dlg-1')).toBe(true);
    expect(afterDialog?.projections.some((e) => e.frame.command === 'get_state')).toBe(true);
    expect(projection.metrics().totalBytes).toBeLessThanOrEqual(1200);

    // Fail closed before admitting an oversize dialog (size * 2 > maxBytes)
    expect(() =>
      projection.record({
        type: 'extension_ui_request',
        method: 'confirm',
        id: 'dlg-huge',
        title: '🚀'.repeat(200),
      }),
    ).toThrow(/exceeds presentation wire budget/u);
    expect(projection.metrics().totalBytes).toBeLessThanOrEqual(1200);

    // Answering dialog removes its projection cleanly
    const answered = projection.record({ type: 'extension_ui_answered', id: 'dlg-1' });
    expect(answered?.projections.some((e) => e.frame.id === 'dlg-1')).toBe(false);
  });

  it('clear() empties retained frames and bytes while keeping revision, dropped, and resetRevision monotonic', () => {
    const projection = createSessionPresentation();
    projection.record({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'a', statusText: '1' });
    const before = projection.resetCustomEntries();
    const after = projection.record({ type: 'agent_settled' })!;
    expect(projection.metrics().totalBytes).toBeGreaterThan(0);

    const cleared = projection.clear();
    expect(cleared.events).toEqual([]);
    expect(cleared.projections).toEqual([]);
    expect(cleared.revision).toBe(after.revision);
    expect(cleared.dropped).toBe(after.dropped);
    expect(cleared.resetRevision).toBe(before.resetRevision);
    expect(projection.metrics()).toEqual({ eventsBytes: 0, projectedBytes: 0, totalBytes: 0 });
  });
});
