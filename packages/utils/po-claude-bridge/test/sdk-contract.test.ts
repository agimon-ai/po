import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { query, type Options, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { expect, it, vi } from 'vitest';

import { wrapSteeringStream } from '../prompt.js';
import { childOptions } from '../sdk-options.js';

const cacheKeys = [
  'CLAUDE_CODE_PROMPT_CACHE_TTL',
  'FORCE_PROMPT_CACHING_5M',
  'CLAUDE_CODE_MESSAGES_PROMPT_CACHE_TTL',
  'ENABLE_PROMPT_CACHING_1H',
  'DISABLE_PROMPT_CACHING',
  'DISABLE_PROMPT_CACHING_HAIKU',
  'DISABLE_PROMPT_CACHING_SONNET',
  'DISABLE_PROMPT_CACHING_OPUS',
  'DISABLE_PROMPT_CACHING_FABLE',
  'DISABLE_PROMPT_CACHING_MYTHOS',
];

// Acknowledge initialization but never finish a turn or exit on stdin EOF.
const stub = `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const record = value => appendFileSync('events', JSON.stringify(value) + '\\n');

setTimeout(() => process.exit(1), 12000);
const keys = ${JSON.stringify([...cacheKeys, 'CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL'])};
record({ pid: process.pid, argv: process.argv.slice(2), env: Object.fromEntries(keys.map(k => [k, process.env[k]])) });
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  record(msg);
  if (msg.type === 'control_request') console.log(JSON.stringify({
    type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} }
  }));
});`;

async function* prompt(content: string, hold?: Promise<void>): AsyncGenerator<SDKUserMessage> {
  yield { type: 'user', session_id: '', parent_tool_use_id: null, message: { role: 'user', content } };
  await hold;
}

it.each([
  { sources: {}, flag: undefined },
  { sources: {}, flag: undefined, disabled: true },
  { sources: { settingSources: [] }, flag: '--setting-sources=' },
  { sources: { settingSources: ['user', 'project'] }, flag: '--setting-sources=user,project' },
] satisfies { sources: Pick<Options, 'settingSources'>; flag: string | undefined; disabled?: boolean }[])(
  'serializes SDK options and aborts a stalled child ($flag)',
  async ({ sources, flag, disabled }) => {
    const cwd = mkdtempSync(join(tmpdir(), 'sdk-contract-'));
    const executable = join(cwd, 'stub.cjs');
    const abortController = new AbortController();
    const events = () =>
      readFileSync(join(cwd, 'events'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    try {
      writeFileSync(executable, stub, { mode: 0o700 });
      for (const key of cacheKeys) vi.stubEnv(key, key.endsWith('TTL') ? '1h' : '1');
      const env: NodeJS.ProcessEnv = {
        HOME: cwd,
        PATH: process.env.PATH,
        CLAUDE_CONFIG_DIR: cwd,
        CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '1h',
      };
      for (const key of cacheKeys) env[key] = process.env[key];
      const { child } = childOptions(env, {}, false, disabled ? 'none' : 'short');
      const settings = { promptCacheTtl: '5m' } as const;
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      const session = query({
        prompt: prompt('initial', hold),
        options: {
          ...sources,
          cwd,
          env: child.env,
          abortController,
          pathToClaudeCodeExecutable: executable,
          settings: child.settings,
          strictMcpConfig: true,
          skills: [],
          verbatimPrompts: true,
        },
      });
      try {
        const users = () => events().filter((event) => event.type === 'user');
        await vi.waitFor(() => expect(users()).toHaveLength(1), { timeout: 2500 });
        await session.streamInput(prompt('steering'));
        await vi.waitFor(() => expect(users()).toHaveLength(2));
        const [spawn] = events();
        const argv: string[] = spawn.argv;
        expect(argv.filter((arg) => arg.startsWith('--setting-sources'))).toEqual(flag ? [flag] : []);
        expect(argv).toContain('--strict-mcp-config');
        expect(argv).toContain('--settings');
        const actual = JSON.parse(argv[argv.indexOf('--settings') + 1]);
        if (disabled) expect(actual).not.toHaveProperty('promptCacheTtl');
        else expect(actual).toMatchObject(settings);
        expect(spawn.env).toEqual({
          CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '1h',
          ...(disabled ? { DISABLE_PROMPT_CACHING: '1' } : {}),
        });
        expect(events()).toContainEqual(
          expect.objectContaining({ request: expect.objectContaining({ subtype: 'initialize', skills: [] }) }),
        );
        expect(users()).toMatchObject(
          ['initial', 'steering'].map((content) => ({ client_composed: true, message: { content } })),
        );
        abortController.abort();
        await vi.waitFor(() => expect(() => process.kill(spawn.pid, 0)).toThrow(/ESRCH/), { timeout: 3500 });
      } finally {
        release();
        session.close();
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  10000,
);

// Steering priority contract. The stub CLI only records stdin, so this pins what
// the SDK transports, not how the real CLI schedules it. 'now' is not proven to
// wait for the tool-result boundary (it may preempt the turn and break single
// placement of a steer), so the bridge keeps 'next' (prompt.ts wrapSteeringStream).
it('transports steering priority verbatim and the bridge steers with next', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'sdk-priority-'));
  const executable = join(cwd, 'stub.cjs');
  const abortController = new AbortController();
  const events = () =>
    readFileSync(join(cwd, 'events'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    writeFileSync(executable, stub, { mode: 0o700 });
    const session = query({
      prompt: prompt('initial', hold),
      options: {
        cwd,
        env: { HOME: cwd, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: cwd },
        abortController,
        pathToClaudeCodeExecutable: executable,
        settingSources: [],
      },
    });
    try {
      const users = () => events().filter((event) => event.type === 'user');
      await vi.waitFor(() => expect(users()).toHaveLength(1), { timeout: 2500 });
      async function* steer(): AsyncGenerator<SDKUserMessage> {
        for (const priority of ['now', 'next'] as const)
          yield { type: 'user', parent_tool_use_id: null, priority, message: { role: 'user', content: priority } };
      }
      await session.streamInput(steer());
      await vi.waitFor(() => expect(users()).toHaveLength(3));
      expect(users().slice(1)).toMatchObject([
        { priority: 'now', message: { content: 'now' } },
        { priority: 'next', message: { content: 'next' } },
      ]);
      const bridged: SDKUserMessage[] = [];
      for await (const message of wrapSteeringStream(['redirect'])) bridged.push(message);
      expect(bridged.map((message) => message.priority)).toEqual(['next']);
      abortController.abort();
    } finally {
      release();
      session.close();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 10000);
