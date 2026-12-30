import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect, Layer, Path } from 'effect';
import { Digest } from 'effect/crypto';
import { afterEach, describe, expect, it } from 'vitest';

import { mergePoConfigs, parsePoConfig } from '../src/services/configPolicy';
import { createReviewConfigService } from '../src/services/reviewConfig';
import { createPoConfigService } from '../src/services/sessionConfig';
import { resolveStoryCandidates } from '../src/services/storyCandidates';

const folders: string[] = [];
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});
async function setup(
  settings = '',
  layers: string[] = [],
  getTrustedFeatureSources?: Parameters<typeof createReviewConfigService>[0]['getTrustedFeatureSources'],
) {
  const dir = mkdtempSync(join(tmpdir(), 'review-policy-'));
  folders.push(dir);
  const root = join(dir, 'repo');
  function write(file: string, text: string) {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  const config = createPoConfigService({
    settings: parsePoConfig(settings, 'config.yaml'),
    requiresRelaunch: false,
    harness: {
      root,
      preset: 'dev',
      layers,
      domains: [],
      profileEnvironment: {},
      skillDirectories: [],
      agentDirectories: [],
      additionalDirectories: [],
      childExtensions: [],
      pluginDirectories: [],
      allowProtectedWrites: false,
      agents: false,
      mcp: false,
    },
  });
  const service = await Effect.runPromise(
    Effect.gen(function* () {
      return createReviewConfigService({
        fs: createNodePlatform().env(dir),
        path: yield* Path.Path,
        digest: yield* Digest.Digest,
        invocation: { runExit: (program, options) => Effect.runPromiseExit(program, { signal: options?.signal }) },
        homeDirectory: join(dir, 'home'),
        environment: {},
        getTrustedFeatureSources,
        getConfigService: () => config,
      });
    }).pipe(Effect.provide(Layer.merge(Path.layer, Digest.layerWebCrypto))),
  );
  return { config, service, write, resolve: (folder = '') => service.resolve({ directory: join(root, folder) }) };
}

describe('review config', () => {
  it('merges per field, replaces lists and rejects invalid fields', () => {
    const host = parsePoConfig(
      'review: {model: first, thinking: high, fallbackModels: [second], timeoutMs: 9000, fallback: configured}',
      'host',
    );
    const repo = parsePoConfig('review: {model: local, fallbackModels: [], typo: 0}', 'repo', { lenient: true });
    expect(repo.diagnostics[0]?.path).toBe('review.typo');
    expect(mergePoConfigs(host, repo.config).review).toEqual({
      model: 'local',
      thinking: 'high',
      fallbackModels: [],
      timeoutMs: 9000,
      fallback: 'configured',
    });
    for (const field of [
      'typo: 1',
      'model: 42',
      'thinking: loud',
      'fallbackModels: [42]',
      'timeoutMs: 0',
      'fallback: never',
    ])
      expect(() => parsePoConfig(`review: {${field}}`, 'bad')).toThrow(/review/);
  });
  it('orders all four tiers and invalidates presets on same-generation replacement', async () => {
    const { config, resolve, write } = await setup(
      'review: {model: review, thinking: medium, fallbackModels: [backup], timeoutMs: 2000}\nsubagents: {model: team, thinking: low, fallbackModels: [last]}',
      ['coding'],
    );
    write(
      'po-lint.config.yaml',
      'llm: {providers: [{tool: script}, {model: " "}, {model: flash-medium, tool: gemini, timeout: 180000}]}',
    );
    write(
      '.po/presets.yaml',
      `layers:
  coding:
    packages:
      - name: '@agimon-ai/po-lint'
        config: {reviewModel: [one,two], reviewTimeoutMs: 3000}`,
    );
    const first = await resolve();
    expect(first.candidates).toEqual([
      { model: 'flash-medium', tool: 'gemini', allowHyphenThinking: true, timeoutMs: 180000 },
      { model: 'one' },
      { model: 'two' },
      { model: 'review', thinking: 'medium' },
      { model: 'backup' },
      { model: 'team', thinking: 'low' },
      { model: 'last' },
    ]);
    expect(first).toMatchObject({ timeoutMs: 3000 });
    write('.po/presets.yaml', 'layers: {coding: {}}');
    expect(await resolve()).toEqual(first);
    const generation = config.generation;
    config.replaceSnapshot({ ...config.getSnapshot() });
    expect(config.generation).toBe(generation);
    const next = await resolve();
    expect(next.identity).not.toBe(first.identity);
    expect(next.timeoutMs).toBe(2000);
    expect(next.candidates[1]?.model).toBe('review');
  });
  it('preserves provider binding and thinking in all three lint model formats', async () => {
    const { resolve, write } = await setup();
    write(
      'po-lint.config.yaml',
      `llm:
  providers:
    - model: openai-codex/gpt-6-luna:medium
    - provider: openai-codex
      model: gpt-6-luna:medium
    - provider: openai-codex
      model: gpt-6-luna
      thinking: medium
    - {provider: [], model: invalid}
    - {model: invalid, thinking: invalid}`,
    );
    expect((await resolve('a/b')).candidates).toMatchObject([
      { model: 'openai-codex/gpt-6-luna:medium' },
      { model: 'openai-codex/gpt-6-luna:medium' },
      { model: 'openai-codex/gpt-6-luna', thinking: 'medium' },
    ]);
  });
  it('inherits, overrides and clears providers inside the workspace only', async () => {
    const { resolve, write } = await setup();
    const provider = (name: string) => `llm: {providers: [{model: ${name}}]}`;
    const names = async () => (await resolve('a/b')).candidates.map((entry) => entry.model);
    write('../po-lint.config.yaml', provider('outside'));
    expect(await names()).toEqual([]);
    write('../home/.po-lint/config.yaml', provider('home'));
    expect(await names()).toEqual(['home']);
    write('po-lint.config.yaml', provider('workspace'));
    write('a/po-lint.config.yaml', 'extends: [ignored]\nllm: {}');
    expect(await names()).toEqual(['workspace']);
    write('.po-lint/config.yaml', provider('private'));
    expect(await names()).toEqual(['private']);
    write('a/po-lint.config.yaml', 'root: true');
    expect(await names()).toEqual([]);
    write('a/vibe-lint.config.yaml', provider('vibe'));
    write('a/po-lint.config.yaml', provider('local'));
    expect(await names()).toEqual(['local']);
    write('a/po-review.config.yaml', provider('preferred'));
    expect(await names()).toEqual(['preferred']);
    write('a/b/po-lint.config.yaml', 'llm: {providers: []}');
    expect(await names()).toEqual([]);
  });
  it('reports malformed policy lazily, honors cancellation and stops on disposal', async () => {
    const { service, resolve, write } = await setup();
    write('po-review.config.yaml', 'llm: [');
    await expect(resolve()).rejects.toThrow(/po-review.config.yaml/);
    write('po-review.config.yaml', '{}');
    await expect(service.resolve({ directory: '.', signal: AbortSignal.abort() })).rejects.toMatchObject({
      name: 'AbortError',
    });
    const pending = resolve();
    service.dispose();
    await expect(pending).rejects.toThrow();
    await expect(resolve()).rejects.toMatchObject({ name: 'AbortError' });
  });
});

it.each([
  '[]',
  '{story: {models:[p/a], fallbackModels: [p/a]}}',
  '{story: {fallbackModels: [p/a,p/a]}}',
  '{story: {fallbackModels: [p/a,p/b,p/c]}}',
  '{story: {trigger: always}}',
  '{bad_id: {}}',
  '{constructor: {}}',
  '{prototype: {}}',
  '{__proto__: {}}',
  '{code: {extra: true}}',
  '{code: {enabled: 1}}',
  '{code: {models: p/m}}',
  '{code: {models: [missing]}}',
  '{code: {models: [p/m, p/m]}}',
  '{code: {models: [p/a,p/b,p/c,p/d]}}',
  '{code: {models: [p/' + 'm'.repeat(255) + ']}}',
])('rejects invalid review features %s', (features) => {
  expect(() => parsePoConfig('review: {features: ' + features + '}', 'host')).toThrow(/review.features/);
});
it('merges trusted layers by field, distinguishes Automatic, and ignores unproven sources', async () => {
  const host = parsePoConfig(
    'review: {features: {code: {models: [p/b,p/a]}, goal: {enabled: true, models: [p/g]}, future: {enabled: false}}}',
    'host',
  );
  const workspace = parsePoConfig('review: {features: {code: {enabled: false}, goal: {models: []}}}', 'workspace');
  expect(mergePoConfigs(host, workspace).review?.features).toEqual({
    code: { enabled: false, models: ['p/b', 'p/a'] },
    goal: { enabled: true, models: [] },
    future: { enabled: false },
  });
  const { service } = await setup('review: {features: {other: {enabled: true}}}', [], () => ({
    host: host.review?.features,
    workspace: workspace.review?.features,
  }));
  expect(service.resolveFeature('code', { defaultEnabled: true })).toEqual({
    enabled: false,
    enabledOrigin: 'workspace',
    models: ['p/b', 'p/a'],
    trigger: 'artifact',
    fallbackModels: [],
    triggerOrigin: 'default',
    fallbackModelsOrigin: 'default',
    modelsOrigin: 'host',
  });
  expect(service.resolveFeature('goal', { defaultEnabled: false })).toEqual({
    enabled: true,
    enabledOrigin: 'host',
    models: [],
    trigger: 'artifact',
    fallbackModels: [],
    triggerOrigin: 'default',
    fallbackModelsOrigin: 'default',
    modelsOrigin: 'workspace',
  });
  expect(service.resolveFeature('other', { defaultEnabled: false })).toEqual({
    enabled: false,
    enabledOrigin: 'default',
    models: [],
    trigger: 'artifact',
    fallbackModels: [],
    triggerOrigin: 'default',
    fallbackModelsOrigin: 'default',
    modelsOrigin: 'default',
  });
});
it('uses only the trusted vision primary and ordered explicit alternatives', async () => {
  const host = parsePoConfig('review: {features: {story: {trigger: on-demand, fallbackModels: [p/b,p/c]}}}', 'host');
  const { service } = await setup('review: {features: {story: {models: [p/repo]}}}', [], () => ({
    host: host.review?.features,
  }));
  const story = service.resolveFeature('story', { defaultEnabled: false });
  expect(story).toMatchObject({
    enabled: false,
    trigger: 'on-demand',
    triggerOrigin: 'host',
    fallbackModelsOrigin: 'host',
  });
  expect(
    resolveStoryCandidates(story, [
      { value: 'p/no' },
      ...['provider/model@20250101', 'p/' + 'x'.repeat(255), 'p/c', 'p/a', 'p/b', 'p/extra'].map((value) => ({
        value,
        input: ['image'] as const,
      })),
    ]),
  ).toEqual(['p/a', 'p/b', 'p/c']);
});

it('never promotes a fallback when an explicit or Automatic vision primary is unavailable', () => {
  const connected = [{ value: 'p/b', input: ['image'] as const }];
  const fallbackModels = ['p/b'];
  const explicit = { models: ['p/a'], fallbackModels };
  expect(resolveStoryCandidates(explicit, connected)).toEqual([]);
  expect(resolveStoryCandidates(explicit, [...connected, { value: 'p/a', input: ['text'] }])).toEqual([]);
  expect(resolveStoryCandidates({ models: [], fallbackModels }, connected)).toEqual([]);
});

it('accepts tier names in review features and resolves or expands them for story candidates', () => {
  const parsed = parsePoConfig(
    'review: {features: {goal: {enabled: true, models: [strong]}, code: {models: [fast, p/custom:low]}, story: {models: [standard], fallbackModels: [strong]}}}',
    'host',
  );
  expect(parsed.review?.features).toEqual({
    goal: { enabled: true, models: ['strong'] },
    code: { models: ['fast', 'p/custom:low'] },
    story: { models: ['standard'], fallbackModels: ['strong'] },
  });
  expect(() => parsePoConfig('review: {features: {goal: {models: [FAST]}}}', 'host')).toThrow(/review.features/);
  const connected = [
    { value: 'p/vision-1', input: ['image'] as const },
    { value: 'p/text-only', input: ['text'] as const },
    { value: 'p/vision-2', input: ['image'] as const },
  ];
  expect(resolveStoryCandidates({ models: ['fast'], fallbackModels: ['standard'] }, connected)).toEqual([
    'fast',
    'standard',
  ]);
  expect(
    resolveStoryCandidates({ models: ['fast'], fallbackModels: [] }, connected, (tier) =>
      tier === 'fast' ? ['p/text-only', 'p/vision-1', 'p/vision-2'] : [],
    ),
  ).toEqual(['p/vision-1', 'p/vision-2']);
});
