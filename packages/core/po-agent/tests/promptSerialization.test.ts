import type { Api, Message, Model, Tool } from '@earendil-works/pi-ai';
import { complete } from '@earendil-works/pi-ai/compat';
import { getBuiltinModel } from '@earendil-works/pi-ai/providers/all';
import { getCurrentSystemPrompt, getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { describe, expect, it, vi } from 'vitest';

import { planSystemEntries } from '../src/services/harness/prompt';

const codex = getBuiltinModel('openai-codex', 'gpt-6.2-sol');
const opus = getBuiltinModel('anthropic', 'claude-opus-5-5');
const exec = { name: 'exec', description: 'original catalog', parameters: { type: 'object', properties: {} } };
const user = (content: string): Message => ({ role: 'user', content, timestamp: 1 });

function update(messages: Message[], sections: Record<string, string>, tools: Tool[] = [exec]) {
  const view = { messages, head: undefined, entries: [], contributions: [] };
  return planSystemEntries(
    view,
    new Map(Object.entries({ core: 'stable instructions', ...sections })),
    tools,
    1,
  ).flatMap((entry) => entry.model ?? []);
}

const history = [...update([], {}), user('first turn')];

// Stop inside Pi after request construction, before any SDK transport. Codex parses the account claim locally.
async function capture(
  model: Model<Api>,
  messages: Message[],
  cacheRetention: 'none' | 'short' | 'long' = 'none',
  sessionId = 'parent',
) {
  const claim = btoa(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } }));
  const fetch = vi.fn(async () => {
    throw new Error('unexpected transport');
  });
  let wire = '';
  const result = await complete(
    model,
    { messages },
    {
      apiKey: `fixture.${claim}.fixture`,
      cacheRetention,
      sessionId,
      fetch,
      onPayload(payload) {
        wire = JSON.stringify(payload);
        throw new Error('captured request');
      },
    },
  );
  expect(fetch).not.toHaveBeenCalled();
  expect(result.errorMessage).toContain('captured request');
  return wire;
}

describe.each([
  [codex, true],
  [opus, true],
  [getBuiltinModel('anthropic', 'claude-sonnet-4-6'), false],
  [getBuiltinModel('google', 'gemini-2.5-flash'), false],
  [getBuiltinModel('google-vertex', 'gemini-3-flash-preview'), false],
  [getBuiltinModel('groq', 'openai/gpt-oss-120b'), false],
] as const)('%s', (model, inline) => {
  it('keeps the serialized history prefix on an ordinary turn', async () => {
    const before = JSON.parse(await capture(model, history));
    const after = JSON.parse(await capture(model, [...history, user('next turn')]));
    const key = before.input ? 'input' : before.contents ? 'contents' : 'messages';
    const end = before[key].findIndex((item: unknown) => JSON.stringify(item).includes('first turn')) + 1;
    expect(end).toBeGreaterThan(0);
    expect(after[key].slice(0, end)).toEqual(before[key].slice(0, end));
    expect(JSON.stringify(after[key].slice(end))).toContain('next turn');
  });

  it('places privileged section changes according to provider capability', async () => {
    let messages = history;
    for (const section of ['plan', 'help', 'goal', 'computer-use', 'voice', 'preset', 'profile']) {
      const value = `instruction:${section}`;
      messages = [...messages, ...update(messages, { [section]: value }), user(`after:${section}`)];
      const wire = await capture(model, messages);
      expect(wire).toContain(value);
      if (inline) {
        expect(wire.indexOf(value)).toBeGreaterThan(wire.indexOf('first turn'));
        // Anthropic queues updates until the next assistant response, after intervening users.
        const payload = JSON.parse(wire);
        const updateMessage = (payload.input ?? payload.messages).find((item: unknown) =>
          JSON.stringify(item).includes(value),
        );
        expect(updateMessage.role).toBe(model === opus ? 'system' : 'developer');
        expect(wire.indexOf(value) < wire.indexOf(`after:${section}`)).toBe(model === codex);
      } else {
        // Google stores systemInstruction in config, after contents in JSON property order.
        const payload = JSON.parse(wire);
        expect(JSON.stringify(payload.system ?? payload.config?.systemInstruction ?? payload.messages[0])).toContain(
          value,
        );
        if (section !== 'plan') expect(wire).not.toContain('instruction:plan');
      }
      expect(wire.indexOf(`after:${section}`)).toBeGreaterThan(wire.indexOf('first turn'));
    }
  });

  it('serializes domain catalog churn, same-name MCP schema replacement and removal', async () => {
    const domain = { ...exec, description: 'changed catalog' };
    const mcp = { ...exec, name: 'lookup', description: 'MCP lookup' };
    const replacement = { ...mcp, parameters: { type: 'object', properties: { region: { type: 'string' } } } };
    const start = [...update([], {}, [exec, mcp]), user('first turn')];
    const changed = [...start, ...update(start, {}, [domain, replacement]), user('second turn')];
    const wire = await capture(model, changed);
    expect(wire).toContain('changed catalog');
    expect(wire).toContain('region');
    expect(wire.includes('original catalog')).toBe(inline);
    const removed = await capture(model, [...changed, ...update(changed, {}, [domain]), user('third turn')]);
    expect(removed.includes('MCP lookup')).toBe(inline);
    if (inline) expect(removed.slice(removed.indexOf('second turn'))).toContain('lookup');
  });
});

it('keeps concurrent retention and fork routing independent', async () => {
  const [short, long, none, parent, child] = await Promise.all([
    capture(opus, history, 'short'),
    capture(opus, history, 'long'),
    capture(opus, history, 'none'),
    capture(codex, history, 'long'),
    capture(codex, history, 'long', 'child'),
  ]);
  expect(short).toContain('cache_control');
  expect(short).not.toContain('"1h"');
  expect(long).toContain('"1h"');
  expect(none).not.toContain('cache_control');
  expect(JSON.parse(parent).prompt_cache_key).toBe('parent');
  expect(JSON.parse(child).prompt_cache_key).toBe('child');
});

it('exposes the Anthropic cache marker on persona before the final effort marker', async () => {
  const mode = update(history, { 'po-mode-plan': 'plan tail' });
  const persona = update([...history, ...mode], { 'po-mode-plan': 'plan tail', persona: 'pinned actor' })[0]!;
  const messages: Message[] = [
    ...history,
    {
      role: 'assistant',
      api: opus.api,
      provider: opus.provider,
      model: opus.id,
      providerThinkingLevel: 'low',
      timestamp: 2,
      stopReason: 'stop',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      content: [
        { type: 'text', text: 'answer' },
        { type: 'thinking', thinking: 'fixture thought', thinkingSignature: 'fixture' },
      ],
    },
    ...mode,
    persona,
  ];
  const payload = JSON.parse(await capture(opus, messages, 'long'));
  expect(messages.at(-1)).toBe(persona);
  expect(JSON.stringify(payload.messages)).toContain('fixture thought');
  expect(payload.messages.slice(-3)).toMatchObject([
    { role: 'system', content: [{ text: expect.stringContaining('plan tail') }] },
    { role: 'system', content: [{ text: expect.stringContaining('pinned actor'), cache_control: { ttl: '1h' } }] },
    { role: 'system', output_config: { effort: 'high' } },
  ]);
});

it('hoists late Anthropic tools when there were no initial declarations', async () => {
  const start = [...update([], {}, []), user('first turn')];
  const payload = JSON.parse(await capture(opus, [...start, ...update(start, {})]));
  expect(payload.tools[0]).toMatchObject({ name: 'exec', description: 'original catalog' });
  expect(JSON.stringify(payload.messages)).not.toContain('tool_addition');
});

it('distinguishes a replayed delta from a flattened post-checkpoint prompt on Codex', async () => {
  const checkpoint = [...update([], {}), user('checkpoint summary')];
  const replay = [...checkpoint, ...update(checkpoint, { profile: 'new profile' }), user('next turn')];
  const flattened: Message[] = [
    { role: 'system', content: getCurrentSystemPrompt(replay), toolsAdded: getCurrentTools(replay), timestamp: 1 },
    ...replay.filter((message) => message.role !== 'system'),
  ];
  const preserved = await capture(codex, replay);
  const reset = await capture(codex, flattened);
  for (const wire of [preserved, reset]) {
    expect(wire).toContain('new profile');
    expect(wire).toContain('checkpoint summary');
  }
  expect(preserved.indexOf('new profile')).toBeGreaterThan(preserved.indexOf('checkpoint summary'));
  expect(reset.indexOf('new profile')).toBeLessThan(reset.indexOf('checkpoint summary'));
});
