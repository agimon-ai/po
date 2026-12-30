import { summarize } from '../../src/services/piSummary';
import { summarize as summarizeNode } from '../../src/services/piSummary/index';
import { summarize as summarizeEdge } from '../../src/services/piSummary/index.edge';

const model = { contextWindow: 64000, maxTokens: 20000, reasoning: true } as Parameters<typeof summarize>[1];
function completion(stopReason = 'stop', type = 'text') {
  return vi.fn().mockResolvedValue({ result: async () => ({ stopReason, content: [{ type, text: 'checkpoint' }] }) });
}

it('renders bounded transcript evidence and forwards the summary budget and cancellation', async () => {
  const complete = completion();
  const signal = new AbortController().signal;
  const result = await summarize(
    [
      { role: 'user', content: 'goal', timestamp: 1 },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'private' },
          { type: 'toolCall', name: 'read', arguments: { file: 'doc' } },
        ],
      } as never,
      {
        role: 'toolResult',
        toolName: 'read',
        toolCallId: '1',
        isError: false,
        timestamp: 2,
        content: [{ type: 'text', text: 'a'.repeat(2000) + 'tail' }],
      },
    ],
    model,
    signal,
    { incremental: true, previousSummary: 'old', steering: 'redirect', userFocus: 'focus' },
    'low',
    complete,
  );
  expect(result).toBe('checkpoint');
  const [, context, options] = complete.mock.calls[0]!;
  const prompt = context.messages[1].content[0].text;
  for (const part of [
    '[User]: goal',
    '[Assistant tool calls]: read(file="doc")',
    '[Tool result]: a',
    '4 more characters truncated',
    'old',
    'redirect',
    'Additional focus: focus',
  ])
    expect(prompt).toContain(part);
  expect(prompt).not.toMatch(/private|tail/u);
  expect(options).toEqual({ signal, maxTokens: 16384, reasoning: 'low' });
});

it('rejects oversized historical evidence before provider dispatch', async () => {
  const complete = completion();
  await expect(
    summarize(
      [],
      { ...model, contextWindow: 18000 },
      undefined,
      { incremental: true, previousSummary: 'history '.repeat(5000) },
      undefined,
      complete,
    ),
  ).rejects.toMatchObject({ code: 'SUMMARY_INPUT_TOO_LARGE', phase: 'summary_input' });
  expect(complete).not.toHaveBeenCalled();
});

it.each([
  ['length', 'text', 'incomplete'],
  ['stop', 'toolCall', 'call a tool'],
  ['error', 'text', 'failed'],
])('rejects unsafe summary %s/%s', async (reason, type, error) => {
  await expect(summarize([], model, undefined, {}, undefined, completion(reason, type))).rejects.toThrow(error);
});

it('produces identical serialized transcripts and budgets on Node and Edge for curated inputs', async ({
  onTestFinished,
}) => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
  onTestFinished(() => {
    clock.mockRestore();
  });
  const messages = [
    { role: 'user', content: 'Keep the existing API', timestamp: 1 },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'hidden reasoning' },
        { type: 'text', text: 'Checking compaction' },
        { type: 'toolCall', id: 'c1', name: 'exec', arguments: { command: 'ls', limit: 5 } },
      ],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude',
      stopReason: 'toolUse',
      timestamp: 2,
    },
    {
      role: 'toolResult',
      toolName: 'exec',
      toolCallId: 'c1',
      isError: false,
      timestamp: 3,
      content: [{ type: 'text', text: 'ok' }],
    },
    {
      role: 'toolResult',
      toolName: 'read',
      toolCallId: 'c2',
      isError: false,
      timestamp: 4,
      content: [{ type: 'text', text: 'x'.repeat(1999) + '😀' + 'after' }],
    },
    {
      role: 'toolResult',
      toolName: 'read',
      toolCallId: 'c3',
      isError: false,
      timestamp: 5,
      content: [{ type: 'text', text: 'y'.repeat(1999) + '\ud800' + 'z' }],
    },
    {
      role: 'compactionSummary',
      summary: 'Earlier setup',
      tokensBefore: 1200,
      timestamp: 6,
    },
  ] as Parameters<typeof summarize>[0];
  const nodeComplete = completion();
  const edgeComplete = completion();
  const input = {
    incremental: true,
    previousSummary: 'prior',
    steering: 'steer',
    userFocus: 'focus',
  };
  await summarizeNode(messages, model, undefined, input, 'low', nodeComplete);
  await summarizeEdge(messages, model, undefined, input, 'low', edgeComplete);
  const [, nodeContext, nodeOptions] = nodeComplete.mock.calls[0]!;
  const [, edgeContext, edgeOptions] = edgeComplete.mock.calls[0]!;
  expect(edgeContext.messages).toEqual(nodeContext.messages);
  expect(edgeOptions).toEqual(nodeOptions);
});
