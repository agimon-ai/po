import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it, vi } from 'vitest';

import { openClaudeBridgeHost } from '../../../cli/po-cli/tests/server/claudeBridgeHost.js';
import { connectAgy, deniedPermission } from '../acp.js';
import { bridgeArgs, prepareHome } from '../home.js';
import { createPoAntigravityProvider } from '../index.js';
import { findConfigOption } from '../models.js';
import { spawnNodeAgyProcess } from '../src/bin/acpHost.js';
import { createNodeBridgeFileSystem } from '../src/bin/fsHost.js';
import { normalizeBridgeContext } from '../transcript.js';
import { createTestMcpCapabilities } from './mcpCapabilities.js';

const reorder = process.env.PO_NEON_REORDER === '1';
const fixed = reorder || process.env.PO_NEON_FIXED_50 === '1';

it.skipIf(process.env.PO_NEON_HOST_CACHE !== '1')(
  reorder
    ? 'Neon Low with alternating tool order'
    : fixed
      ? 'Neon Low through the Po harness for 50 fixed-mode calls'
      : 'Neon Low through the Po harness, including Plan entry and exit',
  { timeout: fixed ? 900000 : 300000, retry: 0 },
  async () => {
    const compact = !fixed && process.env.PO_NEON_COMPACT_BEFORE_PLAN === '1';
    const rounds = reorder ? 6 : fixed ? 50 : 8;
    const limit = rounds + Number(compact);
    const sandbox = mkdtempSync(join(tmpdir(), 'po-neon-'));
    const root = join(sandbox, 'workspace');
    mkdirSync(root);
    const homeDirectory = join(sandbox, 'bridge-home');
    const samples: { input: number; cacheRead: number; cacheWrite: number }[] = [];
    const admission = {
      cwd: root,
      homeDirectory,
      environment: {
        ...process.env,
        AGY_HOME: process.env.AGY_HOME ?? join(process.env.HOME!, '.gemini', 'antigravity-cli'),
      },
      workspaceId: 'fixture',
      filesystemId: 'local',
    };
    const token = {};
    const disposals = new Map<string, (id: string) => Promise<void>>();
    let sessions = 0;
    let calls = 0,
      prompts = 0;
    let host: Awaited<ReturnType<typeof openClaudeBridgeHost>> | undefined;
    const mount = createPoAntigravityProvider({
      cwd: root,
      homeDirectory,
      mcp: createTestMcpCapabilities(),
      resolveSessionContext: (_, key) => (key === token ? admission : undefined),
      onDisposeSession: (id, dispose) => disposals.set(id, dispose),
      processPool: {
        async acquire(spec, start) {
          const child = start(spec);
          try {
            const conn = await child.connection;
            const request = conn.agent.request.bind(conn.agent);
            let config: unknown;
            vi.spyOn(conn.agent, 'request').mockImplementation(async (method, params, options) => {
              if (method === 'session/new') sessions++;
              if (method === 'session/prompt') {
                const current = (key: string) =>
                  (findConfigOption(config, key) as { currentValue?: string } | undefined)?.currentValue;
                expect(current('model')).toBe('gemini-4-neon');
                expect(current('thought_level')).toBe('low');
                if (++prompts > limit) throw new Error('ACP limit');
                if (params && typeof params === 'object' && 'prompt' in params)
                  console.info('wire bytes', prompts, Buffer.byteLength(JSON.stringify(params.prompt)));
              }
              const response = await request(method, params, options);
              if (response && typeof response === 'object') {
                if ('configOptions' in response) config = response.configOptions;
                if (method === 'session/prompt') {
                  const usage = 'usage' in response ? response.usage : undefined;
                  console.info(
                    'ACP',
                    prompts,
                    Object.keys(response),
                    Object.fromEntries(Object.entries(usage ?? {}).filter(([, v]) => typeof v === 'number')),
                  );
                }
              }
              return response;
            });
            const attach = child.attachSession.bind(child);
            vi.spyOn(child, 'attachSession').mockImplementation((id, sink) =>
              attach(id, {
                ...sink,
                onUpdate(params) {
                  const u = params.update;
                  if (u.sessionUpdate === 'usage_update')
                    console.info('window', prompts, u.used, u.size, Object.keys(u));
                  sink.onUpdate(params);
                },
              }),
            );
            return { process: child, release: () => child.close(), invalidate: () => child.close() };
          } catch (error) {
            await child.close();
            throw error;
          }
        },
      },
    });
    try {
      host = await openClaudeBridgeHost(
        root,
        (model, context, options) => {
          if (model.id !== 'gemini-4-neon' || ++calls > limit) throw new Error('Neon limit');
          const opts = {
            ...options,
            reasoning: 'low' as const,
            poProviderSessionToken: token,
            onCacheObservation: (_: unknown, reason?: string) => console.info('reset', calls, reason ?? 'none'),
          };
          if (reorder && calls % 2 === 0) {
            const tools = normalizeBridgeContext(context).tools ?? [];
            expect(tools.length).toBeGreaterThan(1);
            context = { ...context, tools: [...tools].reverse() };
          }
          const stream = mount.provider.streamSimple(model, context, opts);
          void stream.result().then(({ usage: u, stopReason }) => {
            samples.push(u);
            console.info('Po', calls, stopReason, u.input, u.output, u.cacheRead, u.cacheWrite, u.totalTokens);
          });
          return stream;
        },
        true,
        { provider: mount.name, api: mount.name, id: 'gemini-4-neon', name: 'Neon', reasoning: true },
      );
      const sample = crypto.randomUUID() + ' apple pear tomato plum'.repeat(2200);
      for (let i = 0; i < rounds; i++) {
        if (compact && i === 3) {
          await host.runtime.compact('Be concise. Preserve the purpose of the sample without repeating it.');
          expect(calls).toBe(4);
          expect((await host.runtime.readEntries()).entries.some((entry) => entry.type === 'compaction')).toBe(true);
        }
        if (!fixed && (i === 3 || i === 6)) await host.setPlan(i === 3);
        await host.runtime.prompt((i === 0 ? sample : 'Round ' + i) + '. No tools. Reply only OK.');
        expect(calls).toBe(i + 1 + Number(compact && i >= 3));
        expect(prompts).toBe(calls);
        expect(samples).toHaveLength(calls);
        if (reorder) expect(sessions).toBe(1);
      }
      for (const [window, rows] of [
        ['inclusive', samples],
        ['warm', samples.slice(1)],
        [
          'steady',
          fixed ? samples.slice(1) : samples.filter((_, i) => !(compact ? [0, 3, 4, 7] : [0, 3, 6]).includes(i)),
        ],
      ] as const) {
        const reads = rows.reduce((sum, u) => sum + u.cacheRead, 0);
        const input = rows.reduce((sum, u) => sum + u.input + u.cacheWrite + u.cacheRead, 0);
        expect(input).toBeGreaterThan(0);
        console.info(window, {
          hits: rows.filter((u) => u.cacheRead > 0).length,
          requests: rows.length,
          reuse: reads / input,
        });
      }
    } finally {
      try {
        await Promise.all([host?.dispose(), ...Array.from(disposals, ([id, dispose]) => dispose(id))]);
      } finally {
        vi.restoreAllMocks();
        rmSync(sandbox, { recursive: true, force: true });
      }
    }
  },
);

// Same restricted agent, no Po host, no MCP, no bridge rendering or transcript replay.
it.skipIf(process.env.PO_NEON_DIRECT_CACHE !== '1')(
  'Neon Low direct ACP control',
  { timeout: 180000, retry: 0 },
  async () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'po-neon-control-'));
    const cwd = join(sandbox, 'workspace');
    const home = join(sandbox, 'bridge-home');
    try {
      mkdirSync(cwd);
      prepareHome(createNodeBridgeFileSystem(), home, process.env);
      const conn = await connectAgy(
        { command: 'agy', args: bridgeArgs(home), cwd, env: process.env },
        {
          onUpdate() {},
          onPermission: deniedPermission,
          onExit() {},
        },
        spawnNodeAgyProcess,
      );
      try {
        const session = await conn.agent.request('session/new', { cwd, mcpServers: [] });
        const sessionId = session.sessionId;
        let config = session.configOptions;
        const current = (key: string) =>
          (findConfigOption(config, key) as { currentValue?: string } | undefined)?.currentValue;
        for (const [configId, value] of [
          ['model', 'gemini-4-neon'],
          ['thought_level', 'low'],
        ] as const) {
          if (current(configId) !== value)
            config = (await conn.agent.request('session/set_config_option', { sessionId, configId, value }))
              .configOptions;
        }
        const sample = crypto.randomUUID() + ' apple pear tomato plum'.repeat(2200);
        for (let i = 0; i < 6; i++) {
          expect(current('model')).toBe('gemini-4-neon');
          expect(current('thought_level')).toBe('low');
          const text = (i === 0 ? sample : 'Round ' + i) + '. No tools. Reply only OK.';
          const prompt = [{ type: 'text' as const, text }];
          const result = (await conn.agent.request('session/prompt', {
            sessionId,
            prompt,
          })) as import('@agentclientprotocol/sdk').PromptResponse;
          expect(result.stopReason).toBe('end_turn');
          const u = (result as { usage?: Record<string, number> }).usage;
          expect(u).toBeDefined();
          console.info(
            'direct',
            i + 1,
            Buffer.byteLength(JSON.stringify(prompt)),
            u?.inputTokens,
            u?.cachedReadTokens,
            u?.cachedWriteTokens,
            u?.outputTokens,
          );
        }
      } finally {
        await conn.close();
      }
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  },
);
