import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';

import { translateMessage } from '@agimon-ai/po-core/locale';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { createOptimizerSupport } from '../../../src/services/optimizerSupport';
import type { CacheModel, PersistedStatsShardV7 } from '../../../src/services/optimizerSupport/type';

const fs = createNodePlatform().env(tmpdir());
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function fixture(environment: Record<string, string> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'po-cache-support-'));
  directories.push(directory);
  return { directory, support: createOptimizerSupport(directory, environment, fs, path, tmpdir()) };
}
async function loadedSupport(directory: string, environment: Record<string, string>) {
  const support = createOptimizerSupport(directory, environment, fs, path, tmpdir());
  await support.refreshFileConfig();
  return support;
}
const model: CacheModel = {
  provider: 'proxy',
  id: 'gpt-5',
  name: 'GPT 5',
  api: 'openai-completions',
  baseUrl: 'https://proxy.test/v1',
};
function shard(day: string, sessionHash = 'original-session'): PersistedStatsShardV7 {
  return {
    version: 7,
    kind: 'pi-cache-optimizer-shard',
    instanceId: randomUUID(),
    sessionHash,
    process: { pid: process.pid, ppid: process.ppid, instanceStartedAt: 0 },
    lifecycle: { state: 'closed', createdAt: 0, updatedAt: Date.now(), closedAt: Date.now() },
    day,
    globalEpoch: 'initial:global',
    lastRoutedModel: { provider: 'proxy', id: 'gpt-5', name: 'GPT 5' },
    models: {
      'proxy/gpt-5': {
        provider: 'proxy',
        modelId: 'gpt-5',
        api: 'openai-completions',
        modelEpoch: 'initial:model:proxy/gpt-5',
        modelName: 'GPT 5',
        stats: {
          day,
          totalRequests: 2,
          hitRequests: 1,
          cachedInputTokens: 90,
          cacheWriteInputTokens: 0,
          totalInputTokens: 110,
        },
      },
    },
  };
}

describe('upstream V7 disk compatibility', () => {
  it('reads original field layout, ignores malformed/symlink/mismatched files, aggregates independent shards', async () => {
    const { support, directory } = await fixture();
    const day = support.currentLocalDay();
    const a = shard(day);
    const b = shard(day, 'other-session');
    // Original V7 JSON shape, not serialized through a native runtime.
    await mkdir(support.SHARD_FILES_DIR, { recursive: true });
    await writeFile(join(support.SHARD_FILES_DIR, `${a.instanceId}.json`), JSON.stringify(a));
    await support.writeStatsShardV7(join(support.SHARD_FILES_DIR, `${b.instanceId}.json`), b);
    await writeFile(join(support.SHARD_FILES_DIR, 'deadbeef.json'), 'invalid json');
    await writeFile(join(support.SHARD_FILES_DIR, 'abcdef.json'), JSON.stringify(a));
    await symlink(join(support.SHARD_FILES_DIR, `${a.instanceId}.json`), join(support.SHARD_FILES_DIR, 'aaaa.json'));
    const shards = await support.readValidStatsShardsV7();
    expect(shards).toHaveLength(2);
    const aggregate = await support.aggregateStatsShardsV7(shards);
    expect(aggregate.totalsByModel['proxy/gpt-5']).toMatchObject({ totalRequests: 4, cachedInputTokens: 180 });
    expect(aggregate.instancesByModel['proxy/gpt-5']).toBe(2);
    expect(aggregate.sessionsByModel['proxy/gpt-5']).toBe(2);
    expect(aggregate.modelRefsByKey['proxy/gpt-5']?.name).toBe('GPT 5');
    expect(aggregate.lastRoutedModelBySession['original-session']?.id).toBe('gpt-5');
    expect(await support.readValidStatsShardsV7(join(directory, 'missing'))).toEqual([]);
    for (const invalid of [
      null,
      {},
      { ...a, version: 6 },
      { ...a, day: 'invalid' },
      { ...a, globalEpoch: '' },
      { ...a, lifecycle: { state: 'other' } },
      { ...a, process: { pid: 'wrong' } },
    ])
      expect(support.parsePersistedStatsShardV7(invalid)).toBeUndefined();
    const brokenEntry = {
      ...a,
      models: { 'proxy/gpt-5': { ...a.models['proxy/gpt-5'], stats: { day, totalRequests: -1 } } },
    };
    expect(support.parsePersistedStatsShardV7(brokenEntry)?.models).toEqual({});
  });

  it('shares concurrent footer reads only for matching workspace storage and invalidates after writes', async () => {
    const { directory } = await fixture();
    let reads = 0;
    const counted = new Proxy(fs, {
      get(target, key) {
        if (key === 'readTextFile')
          return (...args: Parameters<typeof fs.readTextFile>) => {
            reads++;
            return target.readTextFile(...args);
          };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const workspace = createOptimizerSupport(directory, {}, counted, path, tmpdir());
    const session = (root = directory) =>
      createOptimizerSupport(directory, {}, fs, path, tmpdir(), root, undefined, workspace.footerReader);
    const a = session();
    const b = session();
    const item = shard(a.currentLocalDay());
    const file = join(a.SHARD_FILES_DIR, item.instanceId + '.json');
    await a.writeStatsShardV7(file, item);
    await Promise.all([a.footerReader.read(), b.footerReader.read()]);
    expect(reads).toBe(1);
    await b.writeStatsShardV7(file, item);
    await session('other').footerReader.read();
    await createOptimizerSupport(
      directory,
      {},
      fs,
      path,
      join(directory, 'other-home'),
      directory,
      undefined,
      workspace.footerReader,
    ).footerReader.read();
    expect(reads).toBe(1);
    await a.footerReader.read();
    expect(reads).toBe(2);
    const empty = { ...item, models: {}, lastRoutedModel: undefined };
    await b.writeStatsShardV7(file, empty);
    expect(await a.footerReader.read()).toEqual([]);
    expect(await workspace.readValidStatsShardsV7()).toMatchObject([
      { lifecycle: item.lifecycle, process: item.process },
    ]);
    expect(reads).toBe(3);
  });

  it('rereads only shards whose mtime changed and drops shards that were removed', async () => {
    const { directory } = await fixture();
    const reads: string[] = [];
    const counted = new Proxy(fs, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (key !== 'readTextFile') return typeof value === 'function' ? value.bind(target) : value;
        return (path: string, ...rest: unknown[]) => {
          reads.push(path);
          return (value as (...args: unknown[]) => unknown).call(target, path, ...rest);
        };
      },
    });
    const support = createOptimizerSupport(directory, {}, counted, path, tmpdir());
    const day = support.currentLocalDay();
    const [a, b] = [shard(day), shard(day, 'other-session')];
    const pathOf = (item: PersistedStatsShardV7) => join(support.SHARD_FILES_DIR, `${item.instanceId}.json`);
    for (const item of [a, b]) await support.writeStatsShardV7(pathOf(item), item);
    expect(await support.readValidStatsShardsV7()).toHaveLength(2);
    reads.length = 0;
    expect(await support.readValidStatsShardsV7()).toHaveLength(2);
    expect(reads).toEqual([]);
    const total = (await support.aggregateStatsShardsV7(await support.readValidStatsShardsV7())).totalsByModel;
    expect(total['proxy/gpt-5']?.totalRequests).toBe(4);
    a.models['proxy/gpt-5']!.stats.totalRequests = 5;
    await support.writeStatsShardV7(pathOf(a), a);
    await utimes(pathOf(a), new Date(), new Date(Date.now() + 1000));
    reads.length = 0;
    const updated = await support.readValidStatsShardsV7();
    expect(reads).toEqual([pathOf(a)]);
    expect((await support.aggregateStatsShardsV7(updated)).totalsByModel['proxy/gpt-5']?.totalRequests).toBe(7);
    await rm(pathOf(b));
    expect((await support.readValidStatsShardsV7()).map((item) => item.instanceId)).toEqual([a.instanceId]);
  });

  it('model and global epochs fence old persisted data with the original filenames', async () => {
    const { support, directory } = await fixture();
    const a = shard(support.currentLocalDay());
    const modelEpoch = await support.advanceModelStatsEpoch('proxy/gpt-5');
    expect(await support.readModelStatsEpoch('proxy/gpt-5')).toBe(modelEpoch);
    expect((await support.aggregateStatsShardsV7([a])).totalsByModel).toEqual({});
    a.models['proxy/gpt-5']!.modelEpoch = modelEpoch;
    expect((await support.aggregateStatsShardsV7([a])).totalsByModel['proxy/gpt-5']?.totalRequests).toBe(2);
    const globalEpoch = await support.advanceGlobalStatsEpoch();
    expect(await support.readGlobalStatsEpoch()).toBe(globalEpoch);
    expect((await support.aggregateStatsShardsV7([a])).totalsByModel).toEqual({});
    a.globalEpoch = globalEpoch;
    expect((await support.aggregateStatsShardsV7([a])).totalsByModel['proxy/gpt-5']?.totalRequests).toBe(2);
    await writeFile(join(directory, 'pi-cache-optimizer-stats.d', 'epochs', 'global.json'), '{invalid');
    expect(await support.readGlobalStatsEpoch()).toBe('initial:global');
    const old = { ...a, day: '2000-01-01' };
    expect((await support.aggregateStatsShardsV7([old])).totalsByModel).toEqual({});
  });

  it('GC expires old closed/dead shards and temps, preserves current-day/live-process data, deletes legacy files', async () => {
    const { support, directory } = await fixture();
    const current = shard(support.currentLocalDay());
    const expired = shard('2000-01-01');
    expired.lifecycle.updatedAt = 0;
    const live = shard('2000-01-01');
    live.lifecycle = { state: 'active', createdAt: 0, updatedAt: 0 };
    const dead = shard('2000-01-01');
    dead.lifecycle = { state: 'active', createdAt: 0, updatedAt: 0 };
    dead.process.pid = -1;
    for (const item of [current, expired, live, dead])
      await support.writeStatsShardV7(join(support.SHARD_FILES_DIR, `${item.instanceId}.json`), item);
    const temporary = join(support.SHARD_FILES_DIR, 'old.tmp');
    await writeFile(temporary, '{}');
    await utimes(temporary, 0, 0);
    await writeFile(join(support.SHARD_FILES_DIR, 'fresh.tmp'), '{}');
    await writeFile(join(directory, 'pi-cache-optimizer-stats.json'), '{}');
    await writeFile(join(directory, 'deepseek-cache-optimizer-stats.json'), '{}');
    await support.removeLegacyStatsFiles();
    await support.removeLegacyStatsFiles();
    await expect(readFile(join(directory, 'pi-cache-optimizer-stats.json'))).rejects.toThrow();
    expect(await support.cleanupStatsShardsV7()).toBe(3);
    expect((await support.readValidStatsShardsV7()).map((item) => item.instanceId).sort()).toEqual(
      [current.instanceId, live.instanceId].sort(),
    );
    await support.maybeCleanupStatsShardsV7();
    await support.maybeCleanupStatsShardsV7();
    expect(
      await readFile(join(directory, 'pi-cache-optimizer-stats.d', 'maintenance', 'last-cleanup'), 'utf8'),
    ).toMatch(/^\d+\n$/);
    expect(await support.cleanupStatsShardsV7(Date.now(), join(directory, 'absent'))).toBe(0);
  });

  it('serial async queue does not lose operations after a rejected operation', async () => {
    const { support } = await fixture();
    const serialized = support.createSerializedAsyncRunner();
    const order: string[] = [];
    const failed = serialized(async () => {
      order.push('first');
      throw new Error('expected');
    });
    const next = serialized(async () => {
      order.push('next');
      return 123;
    });
    await expect(failed).rejects.toThrow('expected');
    await expect(next).resolves.toBe(123);
    expect(order).toEqual(['first', 'next']);
  });
});

// Distinct adapter identity matters for direct-provider model alias consolidation.
const families = [
  'deepseek-v3',
  'claude-4',
  'gpt-5',
  'gemini-3',
  'kimi-k2',
  'qwen-3',
  'glm-5',
  'minimax-m2',
  'mimo-v2',
  'hunyuan-3',
  'mistral-large',
  'grok-4',
  'llama-4',
  'nemotron-3',
  'command-r',
  'yi-large',
  'doubao-seed',
  'ernie-4',
  'baichuan-4',
  'step-3',
  'spark-4',
  'internlm-3',
  'gemma-3',
  'phi-4',
  'jamba-2',
  'solar-pro',
  'sonar-pro',
  'nova-pro',
  'reka-core',
  'falcon-3',
  'dbrx',
  'mpt-30b',
  'stablelm-3',
  'aquila-2',
  'exaone-4',
  'hyperclova-x',
  'luminous-base',
  'hermes-3',
  'granite-4',
  'arctic',
  'pangu-4',
  'sensenova-5',
  'zhinao-2',
  'minicpm-4',
  'xverse',
  'orion-14b',
  'openchat-4',
  'vicuna-13b',
  'wizardlm-3',
  'zephyr-7b',
  'dolphin-3',
  'openorca-13b',
  'starling-7b',
  'bloom',
  'rwkv-7',
  'aya-expanse',
];
describe('live provider normalization and diagnostics', () => {
  it.each(families)('normalizes native and raw cache usage for %s', async (id) => {
    const { support } = await fixture();
    const selected = { ...model, id, name: id };
    const adapter = support.selectAdapterForModel(selected);
    expect(adapter, id).toBeDefined();
    const assistant = {
      role: 'assistant',
      model: id,
      provider: selected.provider,
      usage: { input: 10, cacheRead: 90, cacheWrite: 5 },
    };
    expect(support.selectAdapterForAssistantMessage(assistant, selected)).toBe(adapter);
    expect(adapter!.normalizeUsage(assistant)).toEqual({ cacheRead: 90, cacheWrite: 5, totalInput: 105 });
    expect(adapter!.normalizeUsage({ ...assistant, usage: {} })).toBeUndefined();
    expect(support.hasMissingUsageFields({ ...assistant, usage: {} }, adapter!)).toBe(true);
    expect(support.hasMissingUsageFields(assistant, adapter!)).toBe(false);
    expect(support.formatCacheStats(adapter!, support.emptyCacheStats())).toContain('0/0');
    const notices: string[] = [];
    support.notifyCacheCompatIfNeeded(selected, (text) => notices.push(text), new Set());
    support.buildFixSuggestion(selected);
    expect(support.selectAdapterForAssistantMessage({ role: 'user', model: id }, selected)).toBeUndefined();
  });

  it('retains raw provider fallbacks and input-only DeepSeek samples', async () => {
    const { support } = await fixture();
    const cases: [string, Record<string, unknown>, { cacheRead: number; cacheWrite: number; totalInput: number }][] = [
      [
        'deepseek-v3',
        { prompt_tokens: 100, prompt_cache_hit_tokens: 90, prompt_cache_miss_tokens: 10 },
        { cacheRead: 90, cacheWrite: 0, totalInput: 100 },
      ],
      ['deepseek-v3', { input: 12 }, { cacheRead: 0, cacheWrite: 0, totalInput: 12 }],
      [
        'gpt-5',
        { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 90 } },
        { cacheRead: 90, cacheWrite: 0, totalInput: 100 },
      ],
      [
        'claude-4',
        { input_tokens: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 5 },
        { cacheRead: 90, cacheWrite: 5, totalInput: 105 },
      ],
      [
        'gemini-3',
        { promptTokenCount: 100, cachedContentTokenCount: 90 },
        { cacheRead: 90, cacheWrite: 0, totalInput: 100 },
      ],
    ];
    for (const [id, usage, expected] of cases) {
      const selected = { ...model, id, name: id };
      const adapter = support.selectAdapterForModel(selected)!;
      expect(adapter.normalizeUsage({ role: 'assistant', model: id, usage })).toEqual(expected);
    }
    expect(support.selectAdapterForModel(undefined)).toBeUndefined();
    expect(support.selectAdapterForModel({ ...model, id: 'unrecognized', name: 'unrecognized' })).toBeUndefined();
  });

  it('reads JSONC compat using provider, last model definition, runtime, then modelOverride precedence without writes', async () => {
    const { support, directory } = await fixture();
    const config = `// compatible read-only file\n{"providers":{"proxy":{"compat":{"sendSessionAffinityHeaders":true,"supportsLongCacheRetention":false},"models":[{"id":"gpt-5","compat":{"sendSessionAffinityHeaders":false}},{"id":"gpt-5","compat":{"sendSessionAffinityHeaders":true}}],"modelOverrides":{"gpt-5":{"compat":{"sendSessionAffinityHeaders":false}}}}}}`;
    const path = join(directory, 'models.json');
    await writeFile(path, config);
    await support.refreshFileConfig();
    const missing = support.buildFixSuggestion({ ...model, compat: { sendSessionAffinityHeaders: true } });
    expect(missing).toBeUndefined();
    expect(support.getCompat({ ...model, compat: { sendSessionAffinityHeaders: true } })).toMatchObject({
      sendSessionAffinityHeaders: false,
      supportsLongCacheRetention: false,
    });
    expect(await support.readEffectiveCompatConfig()).toBeDefined();
    expect(await support.readEffectiveCompatConfig()).toBeDefined();
    expect(await readFile(path, 'utf8')).toBe(config);
    await writeFile(path, '{"providers":{"proxy":{"compat":{"sendSessionAffinityHeaders":true}}}}');
    await support.refreshFileConfig();
    expect(support.buildFixSuggestion(model)).toBeUndefined();
    await writeFile(path, '{"providers":{"proxy":{"compat":{"supportsPromptCacheKey":true}}}}');
    expect(await support.readEffectiveCompatConfig()).toBeUndefined();
    expect(support.buildFixSuggestion(model)?.compatKeys).toEqual({ sendSessionAffinityHeaders: true });
    await writeFile(path, '{invalid');
    expect(await support.readEffectiveCompatConfig()).toBeUndefined();
  });

  it('persistent footer mode wins over admitted env and ambient env is ignored', async () => {
    const { support, directory } = await fixture({ PI_CACHE_OPTIMIZER_FOOTER_MODE: 'process' });
    expect(support.footerStatsMode()).toBe('process');
    for (const [version, footerMode] of [
      [1, 'total'],
      [2, 'session'],
      [3, 'total'],
    ] as const) {
      await writeFile(join(directory, 'pi-cache-optimizer-config.json'), JSON.stringify({ version, footerMode }));
      expect((await loadedSupport(directory, { PI_CACHE_OPTIMIZER_FOOTER_MODE: 'process' })).footerStatsMode()).toBe(
        footerMode,
      );
    }
    await writeFile(join(directory, 'pi-cache-optimizer-config.json'), '{invalid');
    expect((await loadedSupport(directory, {})).footerStatsMode()).toBe('session');
    const stats = support.emptyCacheStats();
    support.addUsageToCacheStats(stats, { cacheRead: 90, cacheWrite: 0, totalInput: 100 });
    const hash = 'testhash';
    const bySession = { [`${hash}:proxy/gpt-5`]: stats };
    expect(support.selectFooterStatsForModel('session', hash, bySession, {}, model)).toBe(stats);
    expect(support.selectFooterStatsForModel('total', hash, {}, { 'proxy/gpt-5': stats }, model)).toBe(stats);
    expect(support.selectFooterStatsForModel('process', hash, {}, {}, model, { 'proxy/gpt-5': stats })).toBe(stats);
    expect(support.selectFooterStatsForModel('session', undefined, {}, {}, model)).toBeUndefined();
    const footer = support.prefixFooterStatus(support.formatCacheStats(support.selectAdapterForModel(model)!, stats));
    expect(footer).toContain('cached tokens 90.0%');
    expect(footer).toContain('requests hit 100.0% (1/1)');
    expect(support.prefixFooterStatus('· already')).toBe('· already');
    expect(support.prefixFooterStatus(undefined)).toBeUndefined();
    expect(
      support.buildExactRouterStatusEntry(hash, bySession, { provider: 'proxy', id: 'gpt-5' }, {}, 'session')?.stats,
    ).toBe(stats);
    expect(support.findBestRouterModelStats('session', hash, bySession, {})?.model.id).toBe('gpt-5');
    expect(support.findBestRouterModelStats('total', hash, {}, { 'proxy/gpt-5': stats })?.model.id).toBe('gpt-5');
    expect(support.findBestRouterModelStats('process', hash, {}, {}, { 'proxy/gpt-5': stats })?.model.id).toBe('gpt-5');
  });
});

describe('read-only configuration boundaries', () => {
  it('validates complete model definitions and partial overrides without rejecting unrelated supported fields', async () => {
    const { support, directory } = await fixture();
    const cost = {
      input: 1,
      output: 2,
      cacheRead: 0,
      cacheWrite: 1,
      tiers: [{ inputTokensAbove: 100, input: 2, output: 3, cacheRead: 1, cacheWrite: 2 }],
    };
    const definition = {
      id: model.id,
      name: 'GPT',
      api: model.api,
      baseUrl: model.baseUrl,
      reasoning: true,
      input: ['text', 'image'],
      thinkingLevelMap: { off: null, low: 'low' },
      cost,
      contextWindow: 100,
      maxTokens: 50,
      samplingParams: { temperature: 1 },
      headers: { 'x-test': 'value' },
      compat: { sendSessionAffinityHeaders: true },
    };
    const override = { ...definition, cost: { input: 2, tiers: cost.tiers } };
    const path = join(directory, 'models.json');
    const config = {
      providers: {
        proxy: {
          name: 'Proxy',
          baseUrl: model.baseUrl,
          api: model.api,
          apiKey: 'env:SECRET',
          authHeader: false,
          oauth: 'radius',
          headers: { 'x-test': 'value' },
          models: [definition],
          modelOverrides: { [model.id]: override },
        },
      },
    };
    const text = JSON.stringify(config);
    await writeFile(path, text);
    expect(await support.readEffectiveCompatConfig()).toEqual(config);
    expect(support.getCompat(model).sendSessionAffinityHeaders).toBe(true);
    expect(await readFile(path, 'utf8')).toBe(text);
    const invalidModels: Record<string, unknown>[] = [
      { id: '' },
      { name: 3 },
      { api: false },
      { baseUrl: '' },
      { reasoning: 'true' },
      { compat: [] },
      { thinkingLevelMap: [] },
      { thinkingLevelMap: { low: 1 } },
      { input: false },
      { input: ['audio'] },
      { cost: false },
      { cost: { input: 1 } },
      { cost: { ...cost, tiers: false } },
      { cost: { ...cost, tiers: [{ ...cost.tiers[0], cacheWrite: 'invalid' }] } },
      { contextWindow: '100' },
      { maxTokens: null },
      { samplingParams: [] },
      { headers: { key: 1 } },
    ];
    for (const patch of invalidModels) {
      const invalid = { ...definition, ...patch };
      await writeFile(path, JSON.stringify({ providers: { proxy: { models: [invalid] } } }));
      expect(await support.readEffectiveCompatConfig(), JSON.stringify(patch)).toBeUndefined();
      await writeFile(path, JSON.stringify({ providers: { proxy: { modelOverrides: { [model.id]: invalid } } } }));
      // Overrides have no id/api/baseUrl contract and accept partial costs.
      if (!(
        'id' in patch ||
        'api' in patch ||
        'baseUrl' in patch ||
        ('cost' in patch && JSON.stringify(patch.cost) === '{"input":1}')
      ))
        expect(await support.readEffectiveCompatConfig(), `override ${JSON.stringify(patch)}`).toBeUndefined();
    }
    for (const provider of [
      null,
      { name: 1 },
      { api: '' },
      { apiKey: false },
      { baseUrl: false },
      { authHeader: 1 },
      { compat: null },
      { oauth: 'other' },
      { headers: [] },
      { models: {} },
      { models: [null] },
      { modelOverrides: [] },
      { modelOverrides: { bad: null } },
    ]) {
      await writeFile(path, JSON.stringify({ providers: { proxy: provider } }));
      expect(await support.readEffectiveCompatConfig(), JSON.stringify(provider)).toBeUndefined();
    }
    for (const root of [[], {}, { providers: [] }]) {
      await writeFile(path, JSON.stringify(root));
      expect(await support.readEffectiveCompatConfig()).toBeUndefined();
    }
  });

  it('merges nested routing compat and handles JSONC comments, escaped strings and trailing commas', async () => {
    const { support, directory } = await fixture();
    await writeFile(
      join(directory, 'models.json'),
      `/* header\n */ {"providers":{"proxy":{"name":"quoted\\"//name","compat":{"openRouterRouting":{"order":["a"],"allow_fallbacks":true}},"models":[{"id":"other"},{"id":"gpt-5","compat":{"openRouterRouting":{"allow_fallbacks":false}}},],"modelOverrides":{"gpt-5":{"compat":{"openRouterRouting":{"order":["b"]}}}},},},}`,
    );
    expect(await support.readEffectiveCompatConfig()).toBeDefined();
    expect(support.getCompat({ ...model, compat: { openRouterRouting: { extra: true } } }).openRouterRouting).toEqual({
      order: ['b'],
      allow_fallbacks: false,
      extra: true,
    });
    // A compat record is accepted if ANY supported API family validates it, as upstream does.
    for (const compat of [
      { maxTokensField: 'invalid' },
      { thinkingFormat: 1 },
      { cacheControlFormat: 'invalid' },
      { deferredToolsMode: false },
      { sessionAffinityFormat: 1 },
      { chatTemplateKwargs: [] },
      { supportsStore: 'invalid' },
    ]) {
      await writeFile(join(directory, 'models.json'), JSON.stringify({ providers: { proxy: { compat } } }));
      expect(await support.readEffectiveCompatConfig()).toBeDefined();
    }
    for (const compat of [
      { supportsLongCacheRetention: 'invalid' },
      { supportsPromptCacheKey: false },
      { supportsDeveloperRole: 'bad', supportsTemperature: 'bad' },
    ]) {
      await writeFile(join(directory, 'models.json'), JSON.stringify({ providers: { proxy: { compat } } }));
      expect(await support.readEffectiveCompatConfig()).toBeUndefined();
    }
  });

  it('retains persisted V1/V2/V3 validation and admitted-env fallback', async () => {
    const { directory } = await fixture();
    const path = join(directory, 'pi-cache-optimizer-config.json');
    for (const config of [
      { version: 1 },
      { version: 2, promptCacheKey: { omit: [' proxy/gpt-5 ', 'proxy/gpt-5'] } },
      { version: 3, footerMode: ' total ', features: { promptRewrite: false }, promptCacheKey: { omit: [] } },
    ]) {
      await writeFile(path, JSON.stringify(config));
      expect((await loadedSupport(directory, { PI_CACHE_OPTIMIZER_FOOTER_MODE: 'process' })).footerStatsMode()).toBe(
        config.footerMode ? 'total' : 'process',
      );
    }
    for (const config of [
      null,
      { version: 9 },
      { version: 1, unknown: true },
      { version: 2, footerMode: 1 },
      { version: 3, footerMode: 'bad' },
      { version: 3, features: [] },
      { version: 3, features: { unknown: true } },
      { version: 3, features: { toolOrder: 1 } },
      { version: 2, promptCacheKey: [] },
      { version: 2, promptCacheKey: { other: [] } },
      { version: 2, promptCacheKey: { omit: false } },
      { version: 2, promptCacheKey: { omit: [''] } },
    ]) {
      await writeFile(path, JSON.stringify(config));
      expect((await loadedSupport(directory, { PI_CACHE_OPTIMIZER_FOOTER_MODE: 'process' })).footerStatsMode()).toBe(
        'process',
      );
    }
    expect((await loadedSupport(directory, { PI_CACHE_OPTIMIZER_FOOTER_MODE: 'invalid' })).footerStatsMode()).toBe(
      'session',
    );
  });
});

describe('usage fallbacks and model-scoped display boundaries', () => {
  it('supports alternate casing, nested metadata, zero and invalid provider usage without inventing hits', async () => {
    const { support } = await fixture();
    const normalize = (id: string, fields: Record<string, unknown>) =>
      support.selectAdapterForModel({ ...model, id })!.normalizeUsage({ role: 'assistant', model: id, ...fields });
    for (const [details, count] of [
      ['promptTokensDetails', 'promptTokens'],
      ['input_tokens_details', 'input_tokens'],
      ['inputTokensDetails', 'inputTokens'],
    ] as const) {
      expect(
        normalize('gpt-5', { usage: { [details]: { cachedTokens: 8, cacheWriteTokens: 2 }, [count]: 20 } }),
      ).toEqual({ cacheRead: 8, cacheWrite: 2, totalInput: 20 });
    }
    expect(normalize('gpt-5', { usage: { input_tokens_details: { cached_tokens: 8 } } })).toEqual({
      cacheRead: 8,
      cacheWrite: 0,
      totalInput: 8,
    });
    expect(
      normalize('claude-4', { usage: { cacheReadInputTokens: 8, cacheCreationInputTokens: 2, inputTokens: 10 } }),
    ).toEqual({ cacheRead: 8, cacheWrite: 2, totalInput: 20 });
    expect(normalize('claude-4', { usage: { cache_creation_input_tokens: 2 } })).toEqual({
      cacheRead: 0,
      cacheWrite: 2,
      totalInput: 2,
    });
    expect(normalize('deepseek-v3', { usage: { prompt_cache_hit_tokens: 8, prompt_cache_miss_tokens: 2 } })).toEqual({
      cacheRead: 8,
      cacheWrite: 0,
      totalInput: 10,
    });
    expect(normalize('deepseek-v3', { usage: { prompt_cache_hit_tokens: 8 } })).toEqual({
      cacheRead: 8,
      cacheWrite: 0,
      totalInput: 8,
    });
    for (const fields of [
      { usageMetadata: { cached_content_token_count: 8, prompt_token_count: 20 } },
      { usage_metadata: { cachedContentTokenCount: 8, inputTokenCount: 20 } },
      { usage: { usageMetadata: { cachedContentTokenCount: 8, input_token_count: 20 } } },
      { usage: { usage_metadata: { cachedContentTokenCount: 8 }, input_tokens: 20 } },
      { usage: { cachedContentTokenCount: 8 } },
    ]) {
      expect(normalize('gemini-3', fields)?.cacheRead).toBe(8);
    }
    for (const id of ['gpt-5', 'claude-4', 'gemini-3', 'deepseek-v3']) {
      expect(normalize(id, {})).toBeUndefined();
      expect(normalize(id, { usage: [] })).toBeUndefined();
      expect(normalize(id, { usage: { input: -1, cacheRead: NaN, cacheWrite: Infinity } })).toBeUndefined();
      expect(normalize(id, { usage: { cacheWrite: 2 } })).toEqual({ cacheRead: 0, cacheWrite: 2, totalInput: 2 });
      const adapter = support.selectAdapterForModel({ ...model, id })!;
      expect(support.hasMissingUsageFields({ role: 'assistant' }, adapter)).toBe(true);
      expect(support.hasMissingUsageFields({ role: 'assistant', usage: { input: 1 } }, adapter)).toBe(false);
    }
  });

  it.each(families)('does not warn when proxy affinity for %s is explicitly opted out', async (id) => {
    const { support } = await fixture();
    const selected = {
      ...model,
      id,
      name: id,
      compat: {
        sendSessionAffinityHeaders: false,
        thinkingFormat: 'deepseek',
        supportsReasoningEffort: false,
        requiresReasoningContentOnAssistantMessages: true,
        cacheControlFormat: 'anthropic',
      },
    };
    const notices: string[] = [];
    support.notifyCacheCompatIfNeeded(selected, (text) => notices.push(text), new Set());
    expect(notices).toEqual([]);
    expect(support.buildFixSuggestion(selected)).toBeUndefined();
  });

  it('pins direct aliases only within the same precise adapter and keeps router status scoped', async () => {
    const { support } = await fixture();
    expect(support.modelFromAssistantMessage(null, model)).toBe(model);
    expect(support.modelFromAssistantMessage({ role: 'assistant' }, undefined)).toBeUndefined();
    expect(
      support.modelFromAssistantMessage({ role: 'assistant', model: model.id, provider: model.provider }, model)?.name,
    ).toBe(model.name);
    const alias = { ...model, id: 'gpt-5-alias' };
    expect(support.consolidateDirectProviderStatsModel(alias, model)?.id).toBe(model.id);
    for (const active of [
      undefined,
      { ...model, provider: 'router' },
      { ...model, api: 'pi-virtual' },
      { ...model, provider: 'other' },
      { ...model, id: 'glm-5', name: 'GLM' },
      { ...model, id: 'unknown', name: 'unknown' },
    ])
      expect(support.consolidateDirectProviderStatsModel(alias, active)).toBe(alias);
    expect(support.consolidateDirectProviderStatsModel(undefined, model)).toBeUndefined();
    const stats = support.emptyCacheStats();
    support.addUsageToCacheStats(stats, { cacheRead: 0, cacheWrite: 0, totalInput: 0 });
    const entries = {
      invalid: stats,
      '/empty': stats,
      'empty/': stats,
      'proxy/unknown': stats,
      'proxy/gpt-5': stats,
      'proxy/gpt-6': { ...stats, totalRequests: 2 },
    };
    expect(support.findBestRouterModelStats('total', undefined, {}, entries)?.model.id).toBe('gpt-6');
    expect(support.findBestRouterModelStats('session', undefined, {}, entries)).toBeUndefined();
    expect(support.buildExactRouterStatusEntry(undefined, {}, undefined)).toBeUndefined();
    expect(support.buildExactRouterStatusEntry('session', {}, { provider: 'proxy', id: 'unknown' })).toBeUndefined();
    expect(
      support.buildExactRouterStatusEntry('session', {}, { provider: 'proxy', id: 'gpt-5' })?.stats.totalRequests,
    ).toBe(0);
    const adapter = support.selectAdapterForModel({ ...model, id: 'claude-4' })!;
    for (const amount of [10, 1000, 10000, 10000000]) {
      const formatted = support.formatCacheStats(adapter, {
        ...stats,
        cachedInputTokens: amount,
        totalInputTokens: amount * 2,
        cacheWriteInputTokens: amount,
      });
      expect(formatted).toContain('50.0%');
      expect(formatted).toContain('write');
    }
    expect(support.prefixFooterStatus('· already')).toBe('· already');
  });
});

it('reports 1% Claude token reuse even when both requests hit', async () => {
  const { support } = await fixture();
  const id = 'claude-4';
  const adapter = support.selectAdapterForModel({ ...model, id })!;
  const stats = support.emptyCacheStats();
  for (const usage of [
    { cacheRead: 1, cacheWrite: 0, input: 1 },
    { cacheRead: 9, cacheWrite: 900, input: 89 },
  ]) {
    support.addUsageToCacheStats(stats, adapter.normalizeUsage({ role: 'assistant', model: id, usage })!);
  }
  const status = support.formatCacheStats(adapter, stats);
  expect(status).toContain('cached tokens 1.0%');
  expect(status).toContain('requests hit 100.0% (2/2)');
});

it('localizes shared cache status for all provider labels without changing counters', async () => {
  const { support } = await fixture();
  const adapter = support.selectAdapterForModel(model)!;
  const catalogs = {
    'zh-CN': {
      'cache.status.summary':
        '{provider} 缓存：缓存词元 {tokenPercent} ({cached}/{total}) · 请求命中 {requestPercent} ({hits}/{requests}){write}',
      'cache.status.unavailable': '不适用',
    },
  };
  for (const locale of [undefined, 'zh-CN', 'en']) {
    const text = support.formatCacheStats(adapter, support.emptyCacheStats(), (key, fallback, vars) =>
      translateMessage(catalogs, locale ?? 'en', key, fallback, vars),
    );
    expect(text).toContain(locale === 'zh-CN' ? '缓存词元 不适用' : 'cached tokens n/a');
    expect(text).toContain('0/0');
  }
});
