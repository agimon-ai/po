import { describe, expect, it } from 'vitest';

import {
  narrationText,
  VOICE_TOOL_NAMES,
  voiceCallSummary,
  voiceFailureReason,
  voiceResultLines,
  voiceResultView,
  voiceStatusLabel,
} from '../src/extensions/workspaces/sessions/(frontend)/tool/_lib/voiceToolRender';

const text = (value: string, details?: unknown) => ({ content: [{ type: 'text', text: value }], details });
const done = { expanded: false, isError: false, isPartial: false };
const expanded = { ...done, expanded: true };
const texts = (lines: Array<{ text: string }>) => lines.map((entry) => entry.text);

describe('voice tool call summaries', () => {
  it('names discover, run, narrate, and handoff calls with what they target', () => {
    expect(VOICE_TOOL_NAMES).toEqual([
      'describe_voice_tools',
      'use_voice_tools',
      'narrate',
      'transfer_voice',
      'voice_status',
    ]);
    expect(voiceCallSummary('voice_status', {})).toMatchObject({ action: 'discover', detail: 'voice_status' });
    expect(voiceCallSummary('describe_voice_tools', {})).toEqual({
      glyph: '☰',
      action: 'discover',
      detailIsName: false,
    });
    expect(voiceCallSummary('describe_voice_tools', { names: ['mode'] })).toEqual({
      glyph: '☰',
      action: 'discover',
      detail: 'mode',
      detailIsName: true,
    });
    expect(voiceCallSummary('describe_voice_tools', { names: ['a', 'b'] }).detail).toBe('· 2 capabilities');
    expect(voiceCallSummary('use_voice_tools', {})).toEqual({ glyph: '▶', action: 'run', detailIsName: false });
    expect(voiceCallSummary('use_voice_tools', { calls: [{ name: 'preset', input: {} }] })).toEqual({
      glyph: '▶',
      action: 'run',
      detail: 'preset',
      detailIsName: true,
    });
    expect(voiceCallSummary('use_voice_tools', { calls: [{ input: {} }] })).toEqual({
      glyph: '▶',
      action: 'run',
      detailIsName: false,
    });
    expect(voiceCallSummary('use_voice_tools', { calls: [{}, {}, 'junk'] }).detail).toBe('· 2 capabilities');
    expect(voiceCallSummary('narrate', {})).toEqual({ action: 'narrate', detailIsName: false });
    expect(voiceCallSummary('narrate', { text: 'hello\n  there' }).detail).toBe('hello there');
    expect(voiceCallSummary('narrate', { text: 'x'.repeat(100) }).detail).toBe(`${'x'.repeat(69)}…`);
    expect(voiceCallSummary('transfer_voice', {})).toEqual({
      glyph: '↪',
      action: 'hand off',
      detailIsName: false,
    });
    expect(voiceCallSummary('transfer_voice', { target: 2 }).detail).toBe('target 2');
  });
});

describe('voice tool result lines', () => {
  it('lists the capability catalog, with schemas once expanded', () => {
    const snapshot = {
      catalogRevision: 3,
      tools: [
        {
          name: 'preset',
          label: 'Preset',
          enabled: true,
          description: 'switch modes',
          inputSchema: {
            type: 'object',
            required: ['mode'],
            properties: {
              mode: { enum: ['a', 'b'] },
              force: { type: 'boolean' },
              level: { type: ['number', 'string'] },
              kind: { const: 'x' },
              any: { anyOf: [{ type: 'string' }, { const: 1 }] },
              odd: {},
              raw: 'junk',
            },
          },
        },
        { name: 'off', enabled: false },
        ...Array.from({ length: 6 }, (_, index) => ({ name: `t${index}`, enabled: true })),
      ],
      conflicts: [{ name: 'dup', message: 'twice' }, {}],
      unknownNames: ['ghost'],
    };
    const collapsed = texts(voiceResultLines('describe_voice_tools', text('', snapshot), done));
    expect(collapsed[0]).toBe('8 voice capabilities · catalog rev 3');
    expect(collapsed[1]).toBe('● Preset · preset');
    expect(collapsed[2]).toBe('○ off · off · disabled');
    expect(collapsed).toContain('… 2 more');
    expect(collapsed).toContain('! dup · twice');
    expect(collapsed).toContain('! capability · Conflicting registrations.');
    expect(collapsed.at(-1)).toBe('? Unknown: ghost');

    const full = texts(voiceResultLines('describe_voice_tools', text('', snapshot), expanded));
    expect(full).toContain('switch modes');
    expect(full).toContain(
      'input  mode: a | b, force?: boolean, level?: number | string, kind?: x, any?: string | 1, odd?: value, raw?: value',
    );
    expect(full).not.toContain('… 2 more');

    const empty = texts(voiceResultLines('describe_voice_tools', text(JSON.stringify({ tools: [] })), done));
    expect(empty).toEqual(['0 voice capabilities', 'No voice capabilities are currently registered.']);
    const schemaless = texts(
      voiceResultLines(
        'describe_voice_tools',
        text('', { tools: [{ name: 'x', enabled: true, inputSchema: {} }] }),
        expanded,
      ),
    );
    expect(schemaless).toEqual(['1 voice capability', '● x · x']);
    const bare = voiceResultLines(
      'describe_voice_tools',
      text('', { tools: [{ name: 'x', enabled: true, inputSchema: { properties: {} } }] }),
      expanded,
    );
    expect(texts(bare)).toContain('input  {}');
  });

  it('lists a batch with each call outcome and its result values', () => {
    const batch = {
      status: 'completed',
      results: [
        { name: 'a', status: 'completed', result: 'done' },
        { name: 'b', status: 'completed', result: { count: 2, tags: ['x', 'y'], nested: { deep: true }, empty: [] } },
        { name: 'c', status: 'failed', error: { message: 'boom' } },
        { name: 'd', status: 'weird' },
        { name: 'e', status: 'completed', result: [{ deep: true }] },
        ...Array.from({ length: 5 }, (_, index) => ({ name: `f${index}`, status: 'not_executed' })),
      ],
      errors: [{ message: 'boom' }, { message: 'other' }, {}],
    };
    const collapsed = texts(voiceResultLines('use_voice_tools', text('', batch), done));
    expect(collapsed[0]).toBe('✓ Voice batch completed · 10 calls');
    expect(collapsed).toContain('✓ a · completed');
    expect(collapsed).toContain('done');
    expect(collapsed).toContain('count 2');
    expect(collapsed).toContain('tags x, y');
    expect(collapsed).toContain('empty none');
    expect(collapsed).not.toContain('nested {…}');
    expect(collapsed).toContain('✗ c · failed · boom');
    expect(collapsed).toContain('✗ d · failed');
    expect(collapsed).toContain('… 2 more');
    expect(collapsed.at(-1)).toBe('✗ other');
    const full = texts(voiceResultLines('use_voice_tools', text('', batch), expanded));
    expect(full).toContain('○ f4 · not executed');
    expect(full).not.toContain('… 2 more');
    // A capability-level error wins over the batch shape.
    expect(
      texts(voiceResultLines('use_voice_tools', text('', { error: { message: 'no host', retryable: true } }), done)),
    ).toEqual(['✗ no host · retryable']);
    expect(texts(voiceResultLines('use_voice_tools', text('', { error: {} }), done))).toEqual([
      '✗ Voice capability failed.',
    ]);
    expect(texts(voiceResultLines('use_voice_tools', text('', { results: [{}] }), done))).toEqual([
      '✗ Voice batch failed · 1 call',
      '✗ capability · failed',
    ]);
  });

  it('falls back to the text with the outcome glyph', () => {
    expect(texts(voiceResultLines('use_voice_tools', text('plain'), done))).toEqual(['✓ plain']);
    expect(texts(voiceResultLines('use_voice_tools', null, { ...done, isPartial: true }))).toEqual(['◐ running']);
    expect(texts(voiceResultLines('describe_voice_tools', null, { ...done, isError: true }))).toEqual([
      '✗ No result details.',
    ]);
    expect(voiceResultLines('use_voice_tools', text('not json'), done)[0]?.tone).toBe('muted');
  });

  it('reduces a narration to one status line', () => {
    expect(texts(voiceResultLines('narrate', text('Narration completed.', { outcome: 'completed' }), done))).toEqual([
      '✓ Narration completed',
    ]);
    expect(texts(voiceResultLines('narrate', text('', { outcome: 'interrupted' }), done))).toEqual([
      '⊘ Narration interrupted',
    ]);
    expect(texts(voiceResultLines('narrate', text('', { outcome: 'odd' }), done))).toEqual(['✗ Narration failed']);
    expect(texts(voiceResultLines('narrate', text('Narration is playing.'), { ...done, isPartial: true }))).toEqual([
      '◐ Narration playing',
    ]);
    expect(texts(voiceResultLines('narrate', text('', { error: { message: 'muted' } }), done))).toEqual(['✗ muted']);
    expect(texts(voiceResultLines('narrate', text('unknown'), done))).toEqual(['✓ unknown']);
  });
});

describe('voice failure reasons and narration text', () => {
  it('reads the reason without a glyph or label, preferring the structured error', () => {
    expect(voiceFailureReason(text('', { error: { message: 'no host', retryable: true } }))).toBe('no host');
    expect(voiceFailureReason(text(JSON.stringify({ error: { message: 'from text' } })))).toBe('from text');
    expect(voiceFailureReason(text('plain\n failure'))).toBe('plain failure');
    expect(voiceFailureReason(text('', { error: {} }))).toBe('');
    expect(voiceFailureReason(null)).toBe('');
  });

  it('normalizes the spoken text to one paragraph', () => {
    expect(narrationText({ text: ' hello\n\n  there ' })).toBe('hello there');
    expect(narrationText({ text: 'ｆｕｌｌ' })).toBe('full');
    expect(narrationText({})).toBe('');
  });
});

describe('voice result views', () => {
  it('lays out the handoff status and other JSON records instead of printing them', () => {
    const status = JSON.stringify({ state: 'active', mode: 'live', manual: 'idle', muted: true });
    expect(voiceResultView('transfer_voice', text(status), done)).toEqual({
      kind: 'status',
      status: { state: 'active', phase: 'active', mode: 'live', manual: 'idle', muted: true },
    });
    const starting = voiceResultView(
      'transfer_voice',
      text('', { state: 'starting', mode: 'legacy', muted: false, error: 'no mic' }),
      done,
    );
    expect(starting).toEqual({
      kind: 'status',
      status: { state: 'starting', phase: 'pending', mode: 'legacy', muted: false, error: 'no mic' },
    });
    expect(voiceResultView('transfer_voice', text('', { state: 'disabled', mode: 'live', muted: 'no' }), done)).toEqual(
      {
        kind: 'fields',
        fields: [
          { key: 'state', value: 'disabled' },
          { key: 'mode', value: 'live' },
          { key: 'muted', value: 'no' },
        ],
      },
    );
    expect(
      voiceResultView(
        'use_voice_tools',
        text(JSON.stringify({ ok: true, list: [{}], nested: { a: 1 }, blank: '' })),
        done,
      ),
    ).toEqual({
      kind: 'fields',
      fields: [
        { key: 'ok', value: 'true' },
        { key: 'list', value: '1 item' },
        { key: 'nested', value: '1 field' },
        { key: 'blank', value: 'empty' },
      ],
    });
  });

  it('keeps toned lines for the known shapes, plain text, and narration', () => {
    expect(voiceResultView('transfer_voice', text('Voice handoff requested.'), done)).toEqual({
      kind: 'lines',
      lines: [{ text: '✓ Voice handoff requested.', tone: 'muted' }],
    });
    expect(voiceResultView('use_voice_tools', text('', { results: [] }), done).kind).toBe('lines');
    expect(voiceResultView('describe_voice_tools', text('', { tools: [] }), done).kind).toBe('lines');
    expect(voiceResultView('use_voice_tools', text('', { error: { message: 'x' } }), done).kind).toBe('lines');
    expect(voiceResultView('narrate', text('', { outcome: 'completed' }), done).kind).toBe('lines');
    expect(voiceResultView('use_voice_tools', null, { ...done, isPartial: true }).kind).toBe('lines');
  });
});

it('translates generated voice copy but preserves names, schemas, payloads, and unknown status literals', () => {
  const labels: Readonly<Record<string, string>> = {
    'voice.ui.discover': '发现',
    'voice.ui.disabled': '已禁用',
    'voice.ui.completed': '已完成',
    'voice.ui.active': '运行中',
    'voice.ui.voiceCapabilities': '{count} 项语音能力',
    'voice.ui.calls': '{count} 次调用',
    'voice.ui.batchOutcome': '语音批次{status} · {calls}',
  };
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    (labels[key] ?? fallback).replace(/\{(\w+)\}/gu, (match, name: string) => String(vars?.[name] ?? match));
  expect(voiceCallSummary('describe_voice_tools', { names: ['preset'] }, t)).toEqual({
    glyph: '☰',
    action: '发现',
    detail: 'preset',
    detailIsName: true,
  });
  expect(
    texts(voiceResultLines('describe_voice_tools', text('', { tools: [{ name: 'mode', enabled: false }] }), done, t)),
  ).toEqual(['1 voice capability', '○ mode · mode · 已禁用']);
  expect(
    texts(
      voiceResultLines(
        'use_voice_tools',
        text('', {
          status: 'completed',
          results: [
            { name: 'mode', status: 'completed', result: 'raw output' },
            { name: 'preset', status: 'completed', result: 'failed' },
          ],
        }),
        done,
        t,
      ),
    ),
  ).toEqual(['✓ 语音批次已完成 · 2 次调用', '✓ mode · 已完成', 'raw output', '✓ preset · 已完成', 'failed']);
  expect(voiceStatusLabel('active', t)).toBe('运行中');
  expect(voiceStatusLabel('FUTURE_STATE', t)).toBe('FUTURE_STATE');
});
