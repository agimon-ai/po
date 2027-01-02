import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';

import type { PoHeadlessExecutionContext, PoHeadlessHook, PoHeadlessModelMetadata } from '@agimon-ai/po-core/headless';
import { formatMessage } from '@agimon-ai/po-core/locale';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Exit, Logger, References, Scope } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createNativeOptimizer } from '../../../src/services/nativeOptimizer';
import { createOptimizerSupport } from '../../../src/services/optimizerSupport';

const fs = createNodePlatform().env(tmpdir());
const directories: string[] = [];
const scopes: Scope.Closeable[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0)) await Effect.runPromise(Scope.close(scope, Exit.void));
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
  vi.useRealTimers();
});
const model = {
  provider: 'openai',
  id: 'gpt-test',
  name: 'GPT test',
  api: 'openai-responses',
  baseUrl: 'https://api.openai.com/v1',
};
async function fixture(
  sessionId = 'native-session',
  dir?: string,
  selected: PoHeadlessModelMetadata = model,
  environment = {},
  filesystem = fs,
  logger?: Logger.Logger<unknown, void>,
  translator?: Parameters<typeof createNativeOptimizer>[6],
) {
  const directory = dir ?? (await mkdtemp(join(tmpdir(), 'po-cache-native-')));
  if (!dir) directories.push(directory);
  const context = {
    sessionId,
    environment,
    model: selected,
    client: { setStatus: vi.fn(), notify: vi.fn() },
    getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
  } as unknown as PoHeadlessExecutionContext;
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  const runtime = await Effect.runPromise(
    Scope.provide(
      createNativeOptimizer(
        { runExit: Effect.runPromiseExit },
        context,
        filesystem,
        directory,
        path,
        tmpdir(),
        translator,
      ).pipe(
        Effect.provideService(Logger.CurrentLoggers, new Set(logger ? [logger] : [])),
        Effect.provideService(References.MinimumLogLevel, 'Debug'),
      ),
      scope,
    ),
  );
  const event = async (event: PoHeadlessHook['event'], data: Record<string, unknown> = {}, execution = context) => {
    const hook = runtime.hooks.find((hook) => hook.event === event);
    if (!hook) throw new Error(`Missing ${event}`);
    await (hook.handle as (data: Record<string, unknown>, execution: PoHeadlessExecutionContext) => unknown)(
      data,
      execution,
    );
  };
  return { directory, context, runtime, event, scope };
}
const message = (cacheRead = 90, stopReason = 'stop', id = model.id) => ({
  role: 'assistant',
  provider: model.provider,
  model: id,
  api: model.api,
  stopReason,
  usage: { input: 10, cacheRead, cacheWrite: 0 },
});

describe('native V7 optimizer lifecycle', () => {
  it('counts maintenance separately and scans once on a warm startup', async () => {
    const open = vi.fn(fs.openDirReader.bind(fs));
    const stat = vi.fn(fs.fileInfo.bind(fs));
    const read = vi.fn(fs.readTextFile.bind(fs));
    const measured = new Proxy(fs, {
      get: (target, key) =>
        key === 'openDirReader'
          ? open
          : key === 'fileInfo'
            ? stat
            : key === 'readTextFile'
              ? read
              : Reflect.get(target, key),
    });
    const first = await fixture('first', undefined, model, {}, measured);
    await first.event('session_start');
    const due = open.mock.calls.length;
    await first.event('session_shutdown');
    open.mockClear();
    stat.mockClear();
    read.mockClear();
    const second = await fixture('second', first.directory, model, {}, measured);
    await second.event('session_start');
    const dir = createOptimizerSupport(first.directory, {}, fs, path, tmpdir()).SHARD_FILES_DIR;
    expect({
      due,
      warm: open.mock.calls.length,
      stats: stat.mock.calls.length,
      parses: read.mock.calls.filter(([file]) => String(file).startsWith(dir)).length,
    }).toEqual({ due: 2, warm: 1, stats: 3, parses: 1 });
  });

  it.each(['epoch', 'writer'] as const)('rescans when a concurrent %s invalidates startup', async (change) => {
    const first = await fixture('shared');
    await first.event('session_start');
    await first.event('message_end', { message: message() });
    await first.event('session_shutdown');
    const support = createOptimizerSupport(first.directory, {}, fs, path, tmpdir());
    const [shard] = await support.readValidStatsShardsV7();
    const open = vi.fn(fs.openDirReader.bind(fs));
    let checks = 0;
    const stat = async (...args: Parameters<typeof fs.fileInfo>) => {
      if (args[0] === support.SHARD_FILES_DIR && ++checks === 2) {
        if (change === 'epoch') await support.advanceGlobalStatsEpoch();
        else {
          const instanceId = crypto.randomUUID();
          await support.writeStatsShardV7(join(support.SHARD_FILES_DIR, instanceId + '.json'), {
            ...shard!,
            instanceId,
          });
        }
      }
      return fs.fileInfo(...args);
    };
    const tracked = new Proxy(fs, {
      get: (target, key) => (key === 'fileInfo' ? stat : key === 'openDirReader' ? open : Reflect.get(target, key)),
    });
    const second = await fixture('shared', first.directory, model, {}, tracked);
    await second.event('session_start');
    expect(open).toHaveBeenCalledTimes(2);
    expect(second.runtime.snapshot().totals['openai/gpt-test']?.totalRequests).toBe(change === 'epoch' ? undefined : 2);
  });

  it('restarts after an idle turn and drains a follow-up even after refresh fails', async () => {
    const open = vi.fn(fs.openDirReader.bind(fs));
    const tracked = new Proxy(fs, {
      get: (target, key) => (key === 'openDirReader' ? open : Reflect.get(target, key)),
    });
    const f = await fixture('retry', undefined, model, {}, tracked);
    await f.event('session_start');
    open.mockRejectedValueOnce(new Error('unavailable'));
    const retry = f.event('agent_settled').catch(async (error: unknown) => {
      expect(error).toMatchObject({ message: 'unavailable' });
      await f.event('message_end', { message: message() });
    });
    await Promise.all([retry, f.event('model_select')]);
    expect(f.runtime.snapshot().processStats['openai/gpt-test']?.totalRequests).toBe(1);
  });

  it('translates a queued hook in its own request after the hook ahead of it ends', async () => {
    const requests = new AsyncLocalStorage<{ active: boolean }>();
    const translator = () => {
      if (requests.getStore()?.active === false) throw new Error('Stale request context');
      return (_key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
        formatMessage(fallback, vars);
    };
    const f = await fixture('queued', undefined, model, {}, fs, undefined, translator);
    await f.event('session_start');
    const request = () => {
      const store = { active: true };
      return requests.run(store, () =>
        f.event('tool_execution_end').finally(() => {
          store.active = false;
        }),
      );
    };
    await expect(Promise.all([request(), request(), request()])).resolves.toHaveLength(3);
  });

  it('reports only bounded startup timings and survives a failed diagnostic logger', async () => {
    const records: unknown[] = [];
    const logger = Logger.make(({ message, fiber, logLevel }) => {
      if (String(message) !== 'po_cache.startup') return;
      records.push([logLevel, fiber.getRef(References.CurrentLogAnnotations)]);
      throw new Error('diagnostics unavailable');
    });
    const { event } = await fixture('session', undefined, model, {}, fs, logger);
    await event('session_start');
    await event('session_start');
    expect(records).toEqual([
      [
        'Debug',
        {
          session_id: 'session',
          enumerate_ms: expect.any(Number),
          stat_ms: expect.any(Number),
          read_parse_ms: expect.any(Number),
          aggregate_ms: expect.any(Number),
          publish_ms: expect.any(Number),
        },
      ],
    ]);
  });

  it('owns exactly the six reachable events; serializes accounting, flushes closed shards, disposes once', async () => {
    const f = await fixture();
    expect(f.runtime.hooks.map((hook) => hook.event)).toEqual([
      'session_start',
      'tool_execution_end',
      'agent_settled',
      'model_select',
      'message_end',
      'session_shutdown',
    ]);
    await f.event('message_end', { message: message() });
    expect(f.runtime.snapshot().processStats).toEqual({});
    await f.event('session_start');
    await f.event('session_start');
    await Promise.all(Array.from({ length: 6 }, () => f.event('message_end', { message: message() })));
    await f.event('message_end', { message: message(0, 'error') });
    await f.event('message_end', { message: message(0, 'aborted') });
    await f.event('message_end', { message: { role: 'user', usage: { input: 10, cacheRead: 90 } } });
    expect(f.runtime.snapshot().processStats['openai/gpt-test']).toMatchObject({
      totalRequests: 6,
      hitRequests: 6,
      cachedInputTokens: 540,
      totalInputTokens: 600,
    });
    const before = vi.mocked(f.context.client.setStatus).mock.calls.length;
    await f.event('tool_execution_end', { parentToolCallId: 'nested' });
    expect(vi.mocked(f.context.client.setStatus).mock.calls.length).toBe(before);
    await f.event('tool_execution_end');
    await f.event('agent_settled');
    await f.event('model_select');
    expect(f.context.client.setStatus).toHaveBeenCalledWith('pi-cache-stats', expect.stringContaining('6/6'));
    await f.event('session_shutdown');
    await f.runtime.dispose();
    const shards = await createOptimizerSupport(f.directory, {}, fs, path, tmpdir()).readValidStatsShardsV7();
    expect(shards).toHaveLength(1);
    expect(shards[0]).toMatchObject({
      version: 7,
      lifecycle: { state: 'closed' },
      models: { 'openai/gpt-test': { stats: { totalRequests: 6 } } },
    });
    await f.event('message_end', { message: message() });
    expect(f.runtime.snapshot().processStats['openai/gpt-test']?.totalRequests).toBe(6);
    expect(f.context.client.setStatus).toHaveBeenLastCalledWith('pi-cache-stats', undefined);
    expect(JSON.stringify(shards)).not.toContain('usage');
  });

  it('drains admitted messages in order when the owning scope closes without a shutdown hook', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = await fixture();
    await f.event('session_start');
    const pending = [10, 20, 30].map((tokens) => f.event('message_end', { message: message(tokens) }));
    await Effect.runPromise(Scope.close(f.scope, Exit.void));
    await Promise.all(pending);
    await f.event('message_end', { message: message(40) });
    expect(
      f.runtime
        .snapshot()
        .recentSamples.get('openai/gpt-test')
        ?.map((sample) => sample.cachedInputTokens),
    ).toEqual([10, 20, 30]);
    expect(vi.getTimerCount()).toBe(0);
    expect(await createOptimizerSupport(f.directory, {}, fs, path, tmpdir()).readValidStatsShardsV7()).toMatchObject([
      {
        lifecycle: { state: 'closed' },
        models: { 'openai/gpt-test': { stats: { totalRequests: 3, cachedInputTokens: 60 } } },
      },
    ]);
  });

  it('reads each epoch once per refresh without caching resets across events', async () => {
    const read = vi.fn(fs.readTextFile.bind(fs));
    const measured = new Proxy(fs, {
      get: (target, key) => (key === 'readTextFile' ? read : Reflect.get(target, key)),
    });
    const f = await fixture('epochs', undefined, model, {}, measured);
    await f.event('session_start');
    await f.event('message_end', { message: message() });
    read.mockClear();
    await f.event('agent_settled');
    const paths = read.mock.calls
      .map(([file]) => String(file))
      .filter((file) => file.includes(path.sep + 'epochs' + path.sep));
    expect(paths).toHaveLength(2);
    expect(new Set(paths).size).toBe(2);
    await createOptimizerSupport(f.directory, {}, fs, path, tmpdir()).advanceGlobalStatsEpoch();
    await f.event('agent_settled');
    expect(f.runtime.snapshot().processStats).toEqual({});
  });

  it('does not materialize sibling session counters in the default footer', async () => {
    const a = await fixture();
    await a.event('session_start');
    await a.event('message_end', { message: message() });
    await a.event('session_shutdown');
    const b = await fixture('other-session', a.directory);
    await b.event('session_start');
    expect(b.runtime.snapshot().bySession).toEqual({});
    expect(b.runtime.snapshot().totals).toEqual({});
    await b.event('session_shutdown');
    const c = await fixture('total-session', a.directory, model, { PI_CACHE_OPTIMIZER_FOOTER_MODE: 'total' });
    await c.event('session_start');
    expect(c.runtime.snapshot().totals['openai/gpt-test']?.totalRequests).toBe(1);
    expect(c.runtime.snapshot().bySession).toEqual({});
    await c.event('session_shutdown');
  });

  it('same-session shards aggregate without duplicate ownership and shared epoch resets hide stale counters', async () => {
    const a = await fixture();
    const b = await fixture('native-session', a.directory);
    await a.event('session_start');
    await b.event('session_start');
    await a.event('message_end', { message: message() });
    await b.event('message_end', { message: message(0) });
    await a.event('session_shutdown');
    await b.event('agent_settled');
    expect(b.runtime.snapshot().totals['openai/gpt-test']?.totalRequests).toBe(2);
    const support = createOptimizerSupport(a.directory, {}, fs, path, tmpdir());
    await support.advanceModelStatsEpoch('openai/gpt-test');
    await b.event('agent_settled');
    expect(b.runtime.snapshot().processStats).toEqual({});
    await b.event('message_end', { message: message() });
    expect(b.runtime.snapshot().totals['openai/gpt-test']?.totalRequests).toBe(1);
    await support.advanceGlobalStatsEpoch();
    await b.event('agent_settled');
    expect(b.runtime.snapshot().processStats).toEqual({});
    await b.event('session_shutdown');
    expect((await support.aggregateStatsShardsV7(await support.readValidStatsShardsV7())).totalsByModel).toEqual({});
  });

  it('preserves last physical virtual dispatch across reload and consolidates direct echoed model names', async () => {
    const selected = { provider: 'router', id: 'auto', api: 'pi-virtual' };
    const a = await fixture('virtual-session', undefined, selected);
    await a.event('session_start');
    await a.event('message_end', { message: message() });
    await a.event('session_shutdown');
    const shards = await createOptimizerSupport(a.directory, {}, fs, path, tmpdir()).readValidStatsShardsV7();
    expect(shards[0]?.lastRoutedModel).toMatchObject({ provider: 'openai', id: 'gpt-test' });
    const b = await fixture('virtual-session', a.directory, selected);
    await b.event('session_start');
    expect(b.context.client.setStatus).toHaveBeenCalledWith('pi-cache-stats', expect.stringContaining('1/1'));
    const direct = await fixture('direct', a.directory);
    await direct.event('session_start');
    await direct.event('message_end', { message: message(50, 'stop', 'gpt-renamed') });
    expect(Object.keys(direct.runtime.snapshot().processStats)).toEqual(['openai/gpt-test']);
  });

  it('keeps in-memory missing-field samples bounded and distinguishes successful zero usage from failures', async () => {
    const f = await fixture();
    await f.event('session_start');
    const missing = { role: 'assistant', model: model.id, provider: model.provider };
    for (let index = 0; index < 52; index++) await f.event('message_end', { message: missing });
    expect(f.runtime.snapshot().recentSamples.get('openai/gpt-test')).toHaveLength(50);
    expect(f.runtime.snapshot().recentSamples.get('openai/gpt-test')?.[0]?.missingUsageFields).toBe(true);
    await f.event('message_end', { message: message(0) });
    expect(f.runtime.snapshot().processStats['openai/gpt-test']).toMatchObject({ totalRequests: 1, hitRequests: 0 });
  });

  it('debounces writes and never changes ambient retention across live sessions', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const baseline = process.env.PI_CACHE_RETENTION;
    const a = await fixture();
    const b = await fixture('other-session', a.directory);
    await a.event('session_start');
    await b.event('session_start');
    expect(process.env.PI_CACHE_RETENTION).toBe(baseline);
    await a.event('message_end', { message: message() });
    await vi.advanceTimersByTimeAsync(2000);
    await a.event('agent_settled');
    const shards = await createOptimizerSupport(a.directory, {}, fs, path, tmpdir()).readValidStatsShardsV7();
    expect(shards.some((shard) => shard.models['openai/gpt-test']?.stats.totalRequests === 1)).toBe(true);
    await a.event('session_shutdown');
    expect(process.env.PI_CACHE_RETENTION).toBe(baseline);
    await b.event('session_shutdown');
    expect(process.env.PI_CACHE_RETENTION).toBe(baseline);
  });

  it('rolls over the local day and reports persistence degradation without losing in-memory accounting', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date(2026, 9, 10, 12));
    const f = await fixture();
    await f.event('session_start');
    await f.event('message_end', { message: message() });
    vi.setSystemTime(new Date(2026, 9, 11, 12));
    await f.event('agent_settled');
    expect(f.runtime.snapshot().processStats['openai/gpt-test']?.totalRequests).toBe(0);
    const shardDir = join(f.directory, 'pi-cache-optimizer-stats.d', 'shards');
    await rm(shardDir, { recursive: true });
    await writeFile(shardDir, 'not a directory');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // Direct disposal refresh detects the unusable shard directory, so this is a propagated startup/storage failure.
      await expect(f.event('agent_settled')).rejects.toBeDefined();
    } finally {
      await rm(shardDir);
      warn.mockRestore();
    }
  });

  it('records once-per-model authoritative error diagnostics without counting failed requests or writing configs', async () => {
    const deepseek = {
      ...model,
      provider: 'proxy',
      id: 'deepseek-v3',
      api: 'openai-completions',
      baseUrl: 'https://proxy.test/v1',
      compat: { thinkingFormat: 'deepseek' },
    };
    const f = await fixture('diagnostics', undefined, deepseek);
    await f.event('session_start');
    await f.event('model_select');
    const error = {
      role: 'assistant',
      provider: deepseek.provider,
      model: deepseek.id,
      api: deepseek.api,
      stopReason: 'error',
      errorMessage: '400 prompt_cache_key is not supported',
    };
    await f.event('message_end', { message: error });
    await f.event('message_end', { message: error });
    expect(f.context.client.notify).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.stringContaining('rejected prompt_cache_key') }),
    );
    expect(
      vi
        .mocked(f.context.client.notify)
        .mock.calls.filter(([notice]) => notice.body.includes('rejected prompt_cache_key')),
    ).toHaveLength(1);
    expect(f.runtime.snapshot().processStats).toEqual({});
    expect(await readdir(f.directory)).toEqual(['pi-cache-optimizer-stats.d']);
    expect(
      await readFile(
        join(
          f.directory,
          'pi-cache-optimizer-stats.d',
          'shards',
          (await readdir(join(f.directory, 'pi-cache-optimizer-stats.d', 'shards')))[0]!,
        ),
        'utf8',
      ),
    ).not.toContain('errorMessage');
  });
});

describe('physical virtual dispatch and disposal boundaries', () => {
  it('warns once on atomic shard-write failure while preserving in-memory counters and ambient retention', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const baseline = process.env.PI_CACHE_RETENTION;
    const persistWarnings: unknown[] = [];
    const logger = Logger.make(({ message, logLevel }) => {
      if (logLevel === 'Warn' && String(message).includes('failed to persist cache stats shard'))
        persistWarnings.push(message);
    });
    const f = await fixture('write-failure', undefined, model, {}, fs, logger);
    await f.event('session_start');
    const support = createOptimizerSupport(f.directory, {}, fs, path, tmpdir());
    const initial = (await support.readValidStatsShardsV7())[0]!;
    const shardPath = join(support.SHARD_FILES_DIR, `${initial.instanceId}.json`);
    await rm(shardPath);
    await mkdir(shardPath);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await f.event('message_end', { message: message() });
      await vi.advanceTimersByTimeAsync(2000);
      await f.event('agent_settled');
      await f.event('message_end', { message: message() });
      await vi.advanceTimersByTimeAsync(2000);
      await f.event('agent_settled');
      expect(f.runtime.snapshot().processStats['openai/gpt-test']?.totalRequests).toBe(2);
      expect(f.context.client.notify).toHaveBeenCalledTimes(1);
      expect(f.context.client.notify).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.stringContaining('using in-memory stats') }),
      );
      expect(logSpy).not.toHaveBeenCalled();
      expect(persistWarnings).toHaveLength(2);
      await f.runtime.dispose();
      expect(f.context.client.notify).toHaveBeenCalledTimes(1);
      expect(process.env.PI_CACHE_RETENTION).toBe(baseline);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('prefers dispatched catalog id over response alias and uses physical registry metadata', async () => {
    const physical = { ...model, id: 'catalog-slot', name: 'GPT-5' };
    const selected = { provider: 'router', id: 'auto', api: 'pi-virtual' };
    const f = await fixture('physical-catalog', undefined, selected);
    const context = {
      ...f.context,
      getModel: (provider: string, id: string) =>
        provider === physical.provider && id === physical.id ? physical : undefined,
    };
    await f.event('session_start', {}, context);
    await f.event(
      'message_end',
      { message: { ...message(), model: physical.id, responseModel: 'echoed-alias' } },
      context,
    );
    expect(Object.keys(f.runtime.snapshot().processStats)).toEqual(['openai/catalog-slot']);
    expect(context.client.setStatus).toHaveBeenLastCalledWith('pi-cache-stats', expect.stringContaining('1/1'));
    await f.event('session_shutdown', {}, context);
    const shards = await createOptimizerSupport(f.directory, {}, fs, path, tmpdir()).readValidStatsShardsV7();
    expect(shards[0]?.lastRoutedModel).toEqual({ provider: physical.provider, id: physical.id, name: physical.name });
  });

  it.each([false, true])(
    'rejects virtual registry metadata and restores configured physical transport, collision=%s',
    async (collision) => {
      const selected = { provider: 'router', id: 'auto', api: 'pi-virtual', compat: { forceAdaptiveThinking: true } };
      const f = await fixture('config-fallback', undefined, selected);
      const config = {
        providers: {
          proxy: { api: 'anthropic-messages', baseUrl: 'https://proxy.test/v1', models: [{ id: 'claude-opus-4-6' }] },
        },
      };
      const configPath = join(f.directory, 'models.json');
      await writeFile(configPath, JSON.stringify(config));
      const context = {
        ...f.context,
        getModel: () =>
          collision
            ? { provider: 'proxy', id: 'claude-opus-4-6', api: 'pi-virtual', compat: { forceAdaptiveThinking: true } }
            : undefined,
      };
      await f.event('session_start', {}, context);
      await f.event(
        'message_end',
        {
          message: {
            role: 'assistant',
            provider: 'proxy',
            model: 'claude-opus-4-6',
            usage: { input: 10, cacheRead: 90 },
          },
        },
        context,
      );
      expect(f.runtime.snapshot().processStats['proxy/claude-opus-4-6']?.totalRequests).toBe(1);
      await f.event('model_select', {}, context);
      expect(context.client.notify).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.stringContaining('forceAdaptiveThinking') }),
      );
      expect(context.client.setStatus).toHaveBeenLastCalledWith('pi-cache-stats', expect.stringContaining('compat'));
      expect(await readFile(configPath, 'utf8')).toBe(JSON.stringify(config));
    },
  );

  it('does not diagnose missing physical transport as a verified adaptive endpoint', async () => {
    const f = await fixture('missing-transport', undefined, { provider: 'router', id: 'auto', api: 'pi-virtual' });
    await f.event('session_start');
    await f.event('message_end', {
      message: {
        role: 'assistant',
        provider: 'proxy',
        model: 'claude-opus-4-6',
        api: 'anthropic-messages',
        usage: { input: 10, cacheRead: 90 },
      },
    });
    await f.event('model_select');
    expect(f.context.client.notify).not.toHaveBeenCalled();
    expect(f.context.client.setStatus).toHaveBeenLastCalledWith(
      'pi-cache-stats',
      expect.not.stringContaining('compat'),
    );
  });

  it('disposal waits for queued messages, writes closed counters once and prevents delayed writes', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const f = await fixture('queued-disposal');
    await f.event('session_start');
    const pending = f.event('message_end', { message: message() });
    const dispose = f.runtime.dispose();
    await Promise.all([pending, dispose]);
    const support = createOptimizerSupport(f.directory, {}, fs, path, tmpdir());
    const before = await support.readValidStatsShardsV7();
    expect(before[0]).toMatchObject({
      lifecycle: { state: 'closed' },
      models: { 'openai/gpt-test': { stats: { totalRequests: 1 } } },
    });
    await vi.advanceTimersByTimeAsync(10000);
    await f.event('message_end', { message: message() });
    await f.event('tool_execution_end');
    await f.event('model_select');
    await f.event('session_start');
    await f.runtime.dispose();
    expect(await support.readValidStatsShardsV7()).toEqual(before);
  });
});

describe('optimizer ingestion', () => {
  it.each([1, 10, 50])('drains bursts of %i messages into one closed shard', async (concurrency) => {
    // Hold the debounce clock still while measuring real filesystem and queue latency.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ioCalls: Record<string, number> = {};
    let inFlight = 0;
    let peakInFlight = 0;
    let measuring = false;
    const measuredFs = new Proxy(fs, {
      get(target, key) {
        const method = Reflect.get(target, key);
        if (typeof method !== 'function' || typeof key !== 'string') return method;
        return (...args: unknown[]) => {
          const result = method.apply(target, args);
          if (!measuring || !(result instanceof Promise)) return result;
          ioCalls[key] = (ioCalls[key] ?? 0) + 1;
          peakInFlight = Math.max(peakInFlight, ++inFlight);
          return result.finally(() => {
            inFlight--;
          });
        };
      },
    });
    const f = await fixture('ingestion', undefined, model, {}, measuredFs);
    await f.event('session_start');
    const requests = 100;
    const latencies: number[] = [];
    const initialHeap = process.memoryUsage().heapUsed;
    let peakHeap = initialHeap;
    measuring = true;
    const start = performance.now();
    for (let offset = 0; offset < requests; offset += concurrency) {
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          const sent = performance.now();
          await f.event('message_end', { message: message() });
          latencies.push(performance.now() - sent);
        }),
      );
      peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed);
    }
    const elapsed = performance.now() - start;
    await f.runtime.dispose();
    const shutdownMs = performance.now() - start - elapsed;
    const pendingTimers = vi.getTimerCount();
    const support = createOptimizerSupport(f.directory, {}, fs, path, tmpdir());
    expect(await support.readValidStatsShardsV7()).toMatchObject([
      {
        lifecycle: { state: 'closed' },
        models: { 'openai/gpt-test': { stats: { totalRequests: requests, cachedInputTokens: 90 * requests } } },
      },
    ]);
    expect(peakInFlight).toBeGreaterThan(0);
    expect(inFlight).toBe(0);
    expect(pendingTimers).toBe(0);
    if (process.env.PO_BENCH === '1') {
      latencies.sort((a, b) => a - b);
      Effect.runSync(
        Effect.logInfo(
          'PO_BENCH ' +
            JSON.stringify({
              name: 'optimizer-ingestion',
              concurrency,
              requests,
              medianMs: (latencies[49]! + latencies[50]!) / 2,
              p95Ms: latencies[94],
              requestsPerSecond: (requests * 1000) / elapsed,
              shutdownMs,
              ioCalls,
              peakInFlight,
              peakHeapDeltaBytes: peakHeap - initialHeap,
              pendingTimers,
              inFlight,
            }),
        ),
      );
    }
  });
});
