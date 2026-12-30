import { expect, it } from 'vitest';

import { recentConversation } from '../../../src/services/recentConversation';

it('keeps the previous and latest user turns with assistant text between, dropping tools and custom messages', () => {
  expect(
    recentConversation([
      { role: 'user', content: 'oldest' },
      { role: 'assistant', content: 'old answer' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'previous' },
          { type: 'image', data: 'x' },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'secret' },
          { type: 'text', text: 'reply' },
        ],
      },
      { role: 'toolResult', content: [{ type: 'text', text: 'tool output' }] },
      { role: 'custom', content: 'injected' },
      { role: 'user', content: 'latest' },
      { role: 'assistant', content: 'after latest' },
    ]),
  ).toEqual([
    { role: 'user', text: 'previous' },
    { role: 'assistant', text: 'reply' },
    { role: 'user', text: 'latest' },
  ]);
});

it('returns nothing without a user message and caps assistant text and count', () => {
  expect(recentConversation([{ role: 'assistant', content: 'hi' }])).toBeUndefined();
  const result = recentConversation([
    { role: 'user', content: 'a' },
    ...Array.from({ length: 20 }, () => ({ role: 'assistant', content: 'x'.repeat(100) })),
    { role: 'user', content: 'b' },
  ]);
  expect(result).toHaveLength(16);
  const big = recentConversation([
    { role: 'user', content: 'a' },
    { role: 'assistant', content: 'x'.repeat(10_000) },
    { role: 'assistant', content: 'dropped' },
    { role: 'user', content: 'b' },
  ]);
  expect(big?.map((message) => message.text.length)).toEqual([1, 4000, 1]);
});

it('stops at the second text-bearing user and ignores assistant text outside the window', () => {
  const unread = {
    get role(): string {
      throw new Error('read older history');
    },
  };
  expect(
    recentConversation([
      unread,
      { role: 'user', content: 'a'.repeat(9000) },
      { role: 'user', content: ' ' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: [{ type: 'image' }] },
      { role: 'user', content: 'last' },
      { role: 'assistant', content: 'after' },
    ]),
  ).toEqual([
    { role: 'user', text: 'a'.repeat(8000) },
    { role: 'assistant', text: 'ok' },
    { role: 'user', text: 'last' },
  ]);
  expect(
    recentConversation([
      { role: 'assistant', content: 'before' },
      { role: 'user', content: 'only' },
    ]),
  ).toEqual([{ role: 'user', text: 'only' }]);
});
