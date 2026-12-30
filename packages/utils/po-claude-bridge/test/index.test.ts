import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DefaultResourceLoader, SettingsManager } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { PROVIDER_ID } from '../convert.js';
import { NOOP_BRIDGE_LOGGER } from '../debug.js';
import registerExtension from '../index.js';
import type { BridgeRuntime } from '../runtime.js';
import { nodeHost } from './node-host.js';

interface FakePi {
  providers: Array<{ id: string; config: Record<string, unknown> }>;
  tools: Array<{ name: string; [k: string]: unknown }>;
  handlers: Record<string, (...args: unknown[]) => unknown>;
  api: unknown;
}

function makeFakePi(): FakePi {
  const providers: FakePi['providers'] = [];
  const tools: FakePi['tools'] = [];
  const handlers: FakePi['handlers'] = {};
  const api = {
    registerProvider: (id: string, config: Record<string, unknown>) => providers.push({ id, config }),
    registerTool: (def: { name: string }) => tools.push(def),
    on: (event: string, handler: (...args: unknown[]) => unknown) => {
      handlers[event] = handler;
    },
  };
  return { providers, tools, handlers, api };
}

function load(pi: FakePi): BridgeRuntime {
  // The extension entry casts its own fake-tolerant boundary; cast here too.
  return registerExtension(pi.api as never, { cwd, host: nodeHost }) as unknown as BridgeRuntime;
}

let home: string;
let cwd: string;
let prevHome: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'cb-home-'));
  cwd = mkdtempSync(join(tmpdir(), 'cb-cwd-'));
  prevHome = process.env.HOME;
  process.env.HOME = home;
  mkdirSync(join(cwd, '.pi'), { recursive: true });
  writeFileSync(join(cwd, '.pi', 'claude-bridge.json'), JSON.stringify({ askClaude: { enabled: true } }));
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

describe('extension registration', () => {
  test('explicit cwd scopes both config and the registered provider without chdir', async () => {
    const originalCwd = process.cwd();
    writeFileSync(join(cwd, '.pi', 'claude-bridge.json'), JSON.stringify({ askClaude: { enabled: false } }));
    const pi = makeFakePi();
    const runtime = load(pi);
    expect(pi.tools).toHaveLength(0);
    let queryCwd: string | undefined;
    runtime.queryFn = ((args) => {
      queryCwd = args.options?.cwd;
      return Object.assign((async function* () {})(), { close() {}, async interrupt() {} });
    }) as BridgeRuntime['queryFn'];
    const stream = pi.providers[0].config.streamSimple as import('../provider.js').StreamSimpleFn;
    const model = (pi.providers[0].config.models as Parameters<typeof stream>[0][])[0];
    const commit = vi.fn(() => expect(queryCwd).toBeUndefined());
    await stream(
      model,
      { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] },
      { poBeforeSend: async () => commit },
    ).result();
    expect(commit).toHaveBeenCalledOnce();
    expect(queryCwd).toBe(cwd);
    expect(process.cwd()).toBe(originalCwd);
  });

  test("loads the built package through Pi's real extension loader", async () => {
    const packagePath = fileURLToPath(new URL('..', import.meta.url));
    // The host wraps the installed named entry because Pi's one-argument
    // default factory cannot receive its loader cwd.
    const { registerClaudeBridge } = await import('../dist/index.mjs');
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: join(home, '.pi', 'agent'),
      settingsManager: SettingsManager.inMemory(),
      extensionFactories: [
        {
          name: packagePath,
          factory(pi) {
            registerClaudeBridge(pi, { cwd });
          },
        },
      ],
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await loader.reload();
    const loaded = loader.getExtensions();
    expect(loaded.errors).toEqual([]);
    expect(loaded.extensions).toHaveLength(1);
    expect(loaded.runtime.pendingProviderRegistrations.map((entry) => entry.name)).toEqual([PROVIDER_ID]);
    const extension = loaded.extensions[0]!;
    expect([...extension.tools.keys()]).toEqual(['AskClaude']);
    expect(typeof extension.tools.get('AskClaude')?.definition.renderCall).toBe('function');
    expect(extension.handlers.has('session_start')).toBe(true);
    expect(extension.handlers.has('session_shutdown')).toBe(true);
  });

  test('registers the provider on every load (clear-then-flush safe)', () => {
    const pi1 = makeFakePi();
    load(pi1);
    const pi2 = makeFakePi();
    load(pi2);

    expect(pi1.providers).toHaveLength(1);
    expect(pi2.providers).toHaveLength(1);

    for (const pi of [pi1, pi2]) {
      const entry = pi.providers[0];
      expect(entry.id).toBe(PROVIDER_ID);
      expect(entry.config.api).toBe('claude-bridge');
      expect(typeof entry.config.streamSimple).toBe('function');
      expect(Array.isArray(entry.config.models)).toBe(true);
      expect((entry.config.models as unknown[]).length).toBeGreaterThan(0);
    }
  });

  test('wires the session lifecycle handlers', () => {
    const pi = makeFakePi();
    load(pi);
    expect(typeof pi.handlers.session_start).toBe('function');
    expect(typeof pi.handlers.session_shutdown).toBe('function');
    expect(typeof pi.handlers.session_compact).toBe('function');
    expect(typeof pi.handlers.session_tree).toBe('function');
    expect(typeof pi.handlers.turn_start).toBe('function');
    expect(typeof pi.handlers.agent_end).toBe('function');
  });

  test("turn_start and session_shutdown run with the session's model and id", async () => {
    const pi = makeFakePi();
    const runtime = load(pi);
    runtime.sessions.commit('sess-1', 2, cwd);
    const ctx = {
      model: { provider: 'openai', id: 'gpt-5' },
      sessionManager: { getSessionId: () => 'pi-session-1' },
    };
    // No bridge query is in flight, so both are no-ops apart from shutdown clearing.
    pi.handlers.turn_start({ type: 'turn_start' }, ctx);
    expect(runtime.sessions.current?.sessionId).toBe('sess-1');
    await pi.handlers.session_shutdown({ type: 'session_shutdown' }, ctx);
    expect(runtime.sessions.current).toBeNull();
  });

  test('session_start caches the system prompt, sets ui, clears the store', () => {
    const pi = makeFakePi();
    const runtime = load(pi);
    const ui = { notify: () => {} } as unknown as BridgeRuntime['ui'];
    const ctx = {
      ui,
      getSystemPrompt: () => ['part one', 'part two'],
    };
    pi.handlers.session_start({ reason: 'startup' }, ctx);

    expect(runtime.ui).toBe(ui);
    expect(runtime.cachedSystemPrompt).toEqual(['part one', 'part two']);
    expect(runtime.sessions.current).toBeNull();
  });

  test('session_compact / session_tree mark the active session for rebuild', () => {
    const pi = makeFakePi();
    const runtime = load(pi);
    runtime.sessions.commit('sess-1234', 3, cwd);
    expect(runtime.sessions.current?.needsRebuild).toBeFalsy();

    pi.handlers.session_compact({});
    expect(runtime.sessions.current?.needsRebuild).toBe(true);

    runtime.sessions.commit('sess-1234', 3, cwd);
    pi.handlers.session_tree({});
    expect(runtime.sessions.current?.needsRebuild).toBe(true);
  });

  test('registers the AskClaude tool by default', () => {
    const pi = makeFakePi();
    load(pi);
    expect(pi.tools.map((t) => t.name)).toContain('AskClaude');
  });

  test('askClaude.enabled: false skips tool registration', () => {
    mkdirSync(join(cwd, '.pi'), { recursive: true });
    writeFileSync(join(cwd, '.pi', 'claude-bridge.json'), JSON.stringify({ askClaude: { enabled: false } }));
    const pi = makeFakePi();
    load(pi);
    expect(pi.tools).toHaveLength(0);
    expect(pi.providers).toHaveLength(1);
  });

  test('askClaude.name overrides the registered tool name', () => {
    mkdirSync(join(cwd, '.pi'), { recursive: true });
    writeFileSync(
      join(cwd, '.pi', 'claude-bridge.json'),
      JSON.stringify({ askClaude: { enabled: true, name: 'ConsultClaude' } }),
    );
    const pi = makeFakePi();
    load(pi);
    expect(pi.tools.map((t) => t.name)).toContain('ConsultClaude');
  });
});

test('lifecycle handlers read only the session manager id, not its full history', async () => {
  const pi = makeFakePi();
  load(pi);
  const accesses: PropertyKey[] = [];
  const manager = new Proxy(
    {},
    {
      get(_target, property) {
        accesses.push(property);
        if (property !== 'getSessionId') throw new Error(`Unexpected session manager read: ${String(property)}`);
        return () => 'pi-session';
      },
    },
  );
  const context = { model: { provider: 'openai', id: 'gpt-5' }, sessionManager: manager };
  pi.handlers.turn_start({}, context);
  await pi.handlers.session_shutdown({}, context);
  expect(accesses).toEqual(['getSessionId', 'getSessionId']);
});

test('registration isolates host environment and omits custom values from logs', () => {
  const debug = vi.fn();
  const logger = { ...NOOP_BRIDGE_LOGGER, debug };
  vi.stubEnv('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', '0');
  try {
    writeFileSync(
      join(cwd, '.pi', 'claude-bridge.json'),
      JSON.stringify({ askClaude: { description: 'private-value', allowFullMode: false, defaultMode: 'full' } }),
    );
    const pi = makeFakePi();
    registerExtension(pi.api as never, { cwd, host: nodeHost, logger });
    expect(pi.tools).toHaveLength(0);
    expect(process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('0');
    expect(JSON.stringify(debug.mock.calls)).not.toContain('private-value');
  } finally {
    vi.unstubAllEnvs();
  }
});

test('session_shutdown closes an attached stream without waiting for the SDK iterator', async () => {
  const pi = makeFakePi();
  const runtime = load(pi);
  const close = vi.fn();
  runtime.queryFn = (() =>
    Object.assign(
      (async function* () {
        yield new Promise<never>(() => {});
      })(),
      { close, async interrupt() {} },
    )) as unknown as BridgeRuntime['queryFn'];
  const stream = pi.providers[0].config.streamSimple as import('../provider.js').StreamSimpleFn;
  const model = (pi.providers[0].config.models as Parameters<typeof stream>[0][])[0];
  const result = stream(
    model,
    { messages: [{ role: 'user', content: 'hi', timestamp: 0 }] },
    { sessionId: 'active' },
  ).result();
  await pi.handlers.session_shutdown({}, { sessionManager: { getSessionId: () => 'active' } });
  expect(close).toHaveBeenCalledTimes(1);
  expect((await result).stopReason).toBe('aborted');
  expect(runtime.sessions.current).toBeNull();
});
