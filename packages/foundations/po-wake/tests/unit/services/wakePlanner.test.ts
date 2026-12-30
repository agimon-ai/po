import type { PoHeadlessToolCompletionRequest } from '@agimon-ai/po-core/headless';
import { expect, it, vi } from 'vitest';

import { planWake } from '../../../src/services/wakePlanner';

const HOUR = 3_600_000;

function input(entries: Record<string, unknown>[], toolCompletion?: { complete: ReturnType<typeof vi.fn> }) {
  return {
    model: 'openai/gpt-5-mini',
    execution: {
      session: {
        entriesNewestFirst: async function* () {
          yield* [...entries].reverse();
        },
      },
      textCompletion: { available: () => true },
      toolCompletion,
    } as never,
    lines: ['- Inbox (0/1 today)'],
    periodMs: HOUR,
    timeZone: 'Australia/Sydney',
    now: Date.UTC(2026, 0, 1),
    signal: new AbortController().signal,
  };
}

it('sends the recent text and standing work as untrusted data, bounded to the period', async () => {
  const complete = vi.fn(async () => ({
    toolCalls: [{ id: 'c', name: 'keep_default', arguments: {} }],
    usage: { totalTokens: 1 },
  }));
  const entries = [
    { type: 'message', message: { role: 'user', content: 'ping me at 5pm' } },
    { type: 'message', message: { role: 'toolResult', content: 'secret tool output' } },
    {
      type: 'message',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Will do.' },
          { type: 'image', data: 'x' },
        ],
      },
    },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall' }] } },
  ];
  expect(await planWake(input(entries, { complete }))).toEqual({ kind: 'keep' });
  const [model, request] = complete.mock.calls[0] as unknown as [string, PoHeadlessToolCompletionRequest];
  expect(model).toBe('openai/gpt-5-mini');
  expect(request).toMatchObject({ maxTokens: 512, recordUsage: true });
  expect(request.systemPrompt).toContain('untrusted data');
  expect(JSON.parse(request.input)).toEqual({
    now: '2026-01-01T00:00:00.000Z',
    timeZone: 'Australia/Sydney',
    defaultPeriodMinutes: 60,
    standingWork: ['- Inbox (0/1 today)'],
    recent: [
      { role: 'user', text: 'ping me at 5pm' },
      { role: 'assistant', text: 'Will do.' },
    ],
  });
  const schedule = request.tools.find((tool) => tool.name === 'schedule_wake')!;
  expect(schedule.parameters).toMatchObject({ properties: { delayMs: { maximum: HOUR } } });
});

it('is unavailable without a tool completion', async () => {
  expect(await planWake(input([]))).toEqual({ kind: 'unavailable' });
});
