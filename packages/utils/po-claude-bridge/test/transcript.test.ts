import type { Context } from '@earendil-works/pi-ai';
import { describe, expect, test } from 'vitest';

import { normalizeBridgeContext } from '../transcript.js';

const tool = (name: string, description = name) =>
  ({ name, description, parameters: { type: 'object', properties: {} } }) as never;
const ctx = (messages: unknown[], extra: Record<string, unknown> = {}) =>
  ({ messages, ...extra }) as unknown as Context;

describe('normalizeBridgeContext', () => {
  test('leaves a pre-0.87 context without system messages untouched', () => {
    const context = ctx([{ role: 'user', content: 'hi' }], {
      systemPrompt: ['legacy'],
      tools: [tool('bash')],
    });
    expect(normalizeBridgeContext(context)).toBe(context);
  });

  test('resolves tools and prompt from system messages and drops them from the transcript', () => {
    const result = normalizeBridgeContext(
      ctx([
        {
          role: 'system',
          content: 'base prompt',
          sections: { rules: '<rules/>', skills: '<available_skills/>' },
          toolsAdded: [tool('bash'), tool('read'), tool('edit')],
          timestamp: 0,
        },
        { role: 'user', content: 'hi' },
        {
          role: 'system',
          content: '',
          sections: { rules: '<rules v2/>', skills: null },
          toolsRemoved: [{ name: 'edit' }],
          toolsAdded: [tool('grep'), tool('read', 'read v2')],
          timestamp: 1,
        },
      ]),
    );

    expect(result.messages.map((m) => m.role)).toEqual(['user']);
    expect(result.tools?.map((t) => t.name)).toEqual(['bash', 'read', 'grep']);
    expect(result.tools?.find((t) => t.name === 'read')?.description).toBe('read v2');
    expect(result.systemPrompt as unknown).toEqual(['base prompt', '<rules v2/>']);
  });

  test('keeps explicit top-level tools and prompt over the replayed ones', () => {
    const result = normalizeBridgeContext(
      ctx(
        [
          { role: 'system', content: 'replayed', toolsAdded: [tool('read')], timestamp: 0 },
          { role: 'user', content: 'hi' },
        ],
        { systemPrompt: ['explicit'], tools: [tool('bash')] },
      ),
    );
    expect(result.tools?.map((t) => t.name)).toEqual(['bash']);
    expect(result.systemPrompt as unknown).toEqual(['explicit']);
  });
});
