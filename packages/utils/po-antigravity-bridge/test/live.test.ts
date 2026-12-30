// Opt-in check against the real Antigravity CLI and the person's sign-in. It
// sends a few short prompts, so it runs only with PO_ANTIGRAVITY_SMOKE=1.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AssistantMessage, Context, Model, Api } from '@earendil-works/pi-ai';
import { afterAll, describe, expect, test } from 'vitest';

import { createStreamAntigravity } from '../provider.js';
import { spawnNodeAgyProcess } from '../src/bin/acpHost.js';
import { createNodeBridgeFileSystem } from '../src/bin/fsHost.js';
import { createTestMcpCapabilities } from './mcpCapabilities.js';

const READ_TOOL = {
  name: 'read',
  description: 'Read a file from the workspace and return its contents.',
  parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
} as unknown as NonNullable<Context['tools']>[number];

describe.skipIf(process.env.PO_ANTIGRAVITY_SMOKE !== '1')('live agy', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'agb-live-'));
  const advertised: string[] = [];
  const bridge = createStreamAntigravity({
    cwdFor: () => cwd,
    configFor: () => ({ command: process.env.AGY_COMMAND ?? 'agy' }),
    env: process.env,
    spawnProcess: spawnNodeAgyProcess,
    fs: createNodeBridgeFileSystem(),
    mcp: createTestMcpCapabilities(),
    onModels: (_config, models) => advertised.push(...models.map((m) => m.value)),
  });
  afterAll(async () => {
    await bridge.dispose('live');
    rmSync(cwd, { recursive: true, force: true });
  });
  const model = {
    id: process.env.AGY_MODEL ?? 'gemini-4-hydrogen',
    api: 'antigravity-bridge',
    provider: 'antigravity-bridge',
  } as Model<Api>;

  test('a Pi tool runs through MCP inside one Antigravity prompt', { timeout: 180_000 }, async () => {
    const ask = {
      role: 'user' as const,
      content:
        'Use the read tool from the pi MCP server on path "notes.txt", then reply with exactly the text it returned.',
      timestamp: 0,
    };
    const first: AssistantMessage = await bridge(
      model,
      { messages: [ask], tools: [READ_TOOL] },
      { sessionId: 'live', reasoning: 'low' },
    ).result();
    expect(first.errorMessage).toBeUndefined();
    expect(first.stopReason).toBe('toolUse');
    const call = first.content.find((block) => block.type === 'toolCall') as {
      id: string;
      name: string;
      arguments: Record<string, unknown>;
    };
    expect(call.name).toBe('read');
    expect(call.arguments).toEqual({ path: 'notes.txt' });
    expect(advertised).toContain(model.id);

    const result = {
      role: 'toolResult' as const,
      toolCallId: call.id,
      toolName: 'read',
      content: [{ type: 'text' as const, text: 'CONTENT-77' }],
      isError: false,
      timestamp: 0,
    };
    const second = await bridge(
      model,
      { messages: [ask, first, result], tools: [READ_TOOL] },
      { sessionId: 'live', reasoning: 'low' },
    ).result();
    expect(second.errorMessage).toBeUndefined();
    expect(second.stopReason).toBe('stop');
    expect(second.content.map((block) => (block.type === 'text' ? block.text : '')).join('')).toContain('CONTENT-77');
    expect(second.usage.totalTokens).toBeGreaterThan(0);
  });
});
