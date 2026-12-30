import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';

import { createPoConfigService, parsePoConfig, PO_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { loadHarnessStateAsync } from '@agimon-ai/po-config/harnessStore';
import { readPoSessionEnvironment } from '@agimon-ai/po-core/extensionRunnerHost';
import type { PoHeadlessExecutionContext, PoHeadlessHook, PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Logger, Tracer } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';

const scopes: PoServerScope[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await scope.dispose();
});

async function fixture(environment: Record<string, string> = {}) {
  const hooks: PoHeadlessHook[] = [];
  const host: PoHeadlessHostService = {
    forOwner: () => host,
    context: {
      sessionId: 'cache-headless-test',
      environment,
      configHomeDirectory: tmpdir(),
      client: { setStatus: vi.fn(), notify: vi.fn() },
    },
    registerResource: () => ({ dispose: vi.fn() }),
    registerHook: (hook: PoHeadlessHook) => {
      hooks.push(hook);
      return { dispose: vi.fn() };
    },
  } as unknown as PoHeadlessHostService;
  // A tree of one, as hub-less hosts open the session scope.
  const spans: Tracer.Span[] = [];
  const tracer = Tracer.make({
    span(options) {
      const span = Tracer.nativeTracer.span(options);
      spans.push(span);
      return span;
    },
  });
  const telemetry = {
    tracer,
    logger: Logger.make(() => undefined),
    endpointSource: 'none' as const,
    flush: async () => {},
  };
  const scope = await PoServerScope.open('session');
  scopes.push(scope);
  await scope.bind(PoHeadlessHost, host);
  // Serving the scope publishes po/fs (host-level) from the Node platform, as a real owner does.
  const platform = createNodePlatform({ homeDirectory: tmpdir() });
  await scope.serve({
    host: {
      scope: 'session',
      context: { scope: 'session', sessionId: 'cache-headless-test', cwd: tmpdir(), onNotice: vi.fn() },
      registerApi: () => ({ mounted: true, dispose: vi.fn() }),
      registerChannel: () => ({ mounted: true, dispose: vi.fn() }),
      registerMethod: () => ({ mounted: true, dispose: vi.fn() }),
      mounted: () => [],
      mountedChannels: () => [],
    },
    platform: { ...platform, telemetry },
  });
  const harness = (
    await loadHarnessStateAsync(
      platform.env(tmpdir()),
      readPoSessionEnvironment('cache-headless-test'),
      BACKGROUND_CONTEXT,
      undefined,
      path,
    )
  ).state;
  await scope.bind(
    PO_CONFIG_CONTRACT,
    createPoConfigService({
      settings: parsePoConfig('', 'cache-test.yaml'),
      harness,
      requiresRelaunch: false,
    }),
  );
  await scope.install([serverPlugin], {
    onPackageFailed: (failure) => {
      throw new Error(`po-cache did not install: ${failure.reason}`);
    },
  });
  const dispose = () => scope.uninstall([serverPlugin.name]);
  const hook = hooks.find(({ event }) => event === 'before_provider_request') as
    | PoHeadlessHook<'before_provider_request'>
    | undefined;
  if (!hook) throw new Error('Cache provider hook was not registered');
  const execution = {
    sessionId: 'cache-headless-test',
    model: { provider: 'other-provider', id: 'selected-model' },
    selection: { preset: 'development', activeLayers: [], domains: [], state: {} },
  } as unknown as PoHeadlessExecutionContext;
  return { execution, hook, hooks, dispose, spans };
}

const model = { provider: 'openai-codex', id: 'gpt-test', api: 'openai-codex-responses' };
describe('cache headless provider hook', () => {
  it('rewrites a native request using its model metadata without leaking metadata onto the wire', async () => {
    const { execution, hook } = await fixture();
    const payload = { model: 'gpt-test', instructions: 'stable prompt', input: [], prompt_cache_key: 'pi-session' };
    const event = { lane: 'main', runId: 'run-1', model, payload };
    const result = await hook.handle(event, execution);
    expect(result).toEqual({ payload: { ...payload, prompt_cache_key: expect.stringMatching(/^dpc1_/) } });
    expect(payload.prompt_cache_key).toBe('pi-session');
    expect(await hook.handle({ ...event, runId: 'run-2' }, execution)).toEqual(result);
    if (!result) throw new Error('Cache key was not rewritten');
    expect(await hook.handle({ ...event, payload: result.payload }, execution)).toBeUndefined();
    expect(await hook.handle(event, { ...execution, sessionId: 'another-session' })).not.toEqual(result);
  });

  it('keeps one key across mode, profile and preset changes, since the transcript only grows', async () => {
    const { execution, hook } = await fixture();
    const event = {
      lane: 'main',
      runId: 'run-1',
      model,
      payload: { model: 'gpt-test', prompt_cache_key: 'pi-session' },
    };
    const key = async (selection: PoHeadlessExecutionContext['selection']) =>
      (await hook.handle(event, { ...execution, selection })) as { payload: object };
    const base = await key(execution.selection);
    const selections: PoHeadlessExecutionContext['selection'][] = [
      { preset: 'development', activeLayers: [], domains: [], state: { mode: ['plan'] } },
      { preset: 'development', activeLayers: [], domains: [], state: {}, profile: 'writer' },
      { preset: 'other', activeLayers: ['web'], domains: ['apps'], state: { mode: ['goal'] } },
    ];
    for (const selection of selections) expect(await key(selection)).toEqual(base);
  });

  it('returns no patch when the native provider omits its cache key', async () => {
    const { execution, hook } = await fixture();
    expect(
      await hook.handle({ lane: 'main', runId: 'run-2', model, payload: { model: 'gpt-test' } }, execution),
    ).toBeUndefined();
  });

  it.each([undefined, 'anthropic-messages', 'unknown-api'])(
    'does not infer cache capability for %s from the body',
    async (api) => {
      const { execution, hook } = await fixture();
      const requestModel = { ...model, api };
      const result = await hook.handle(
        {
          lane: 'main',
          runId: 'run-3',
          model: requestModel,
          payload: { api: 'openai-codex-responses', model: 'gpt-test', prompt_cache_key: 'pi-session' },
        },
        execution,
      );
      expect(result).toBeUndefined();
    },
  );
});

describe('generated native cache lifecycle ownership', () => {
  it('runs startup/message/shutdown exactly once through the generated server plugin and disposes resources', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'po-cache-plugin-'));
    vi.stubEnv('PI_CODING_AGENT_DIR', join(directory, 'ambient'));
    const f = await fixture({ PI_CODING_AGENT_DIR: directory });
    const execution = {
      ...f.execution,
      environment: {},
      client: { setStatus: vi.fn(), notify: vi.fn(), request: vi.fn() },
      model: {
        provider: 'openai',
        id: 'gpt-test',
        api: 'openai-responses',
        name: 'GPT test',
        baseUrl: 'https://api.openai.com/v1',
      },
    };
    async function emit(event: PoHeadlessHook['event'], data: Record<string, unknown> = {}) {
      const matching = f.hooks.filter((hook) => hook.event === event);
      expect(matching).toHaveLength(1);
      await (matching[0]!.handle as (data: Record<string, unknown>, execution: PoHeadlessExecutionContext) => unknown)(
        data,
        execution,
      );
    }
    try {
      await emit('session_start');
      await emit('message_end', {
        message: {
          role: 'assistant',
          provider: 'openai',
          model: 'gpt-test',
          api: 'openai-responses',
          usage: { input: 10, cacheRead: 90, cacheWrite: 0 },
        },
      });
      expect(execution.client.setStatus).toHaveBeenCalledWith('pi-cache-stats', expect.stringContaining('1/1'));
      expect(
        f.spans
          .filter((span) => span.name === 'po_cache.observe_message')
          .map((span) => span.attributes.get('outcome')),
      ).toEqual(['success']);
      await emit('session_shutdown');
      expect(await readdir(directory)).toContain('pi-cache-optimizer-stats.d');
      expect(await readdir(directory)).not.toContain('ambient');
      expect(execution.client.setStatus).toHaveBeenLastCalledWith('pi-cache-stats', undefined);
    } finally {
      await f.dispose?.();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
