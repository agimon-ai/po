import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createHostConfigService, createWorkspaceConfigService } from '@agimon-ai/po-config';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Value } from 'typebox/value';
import { afterEach, expect, it, vi } from 'vitest';

import {
  ReviewSettingsPreviewRequestSchema,
  ReviewSettingsPreviewSchema,
  ReviewSettingsStateSchema,
  ReviewSettingsWriteSchema,
} from '../../../src/schemas/reviewSettings';
import { createReviewSettingsApi } from '../../../src/services/reviewSettingsApi';
import { createReviewSettingsRegistry } from '../../../src/services/reviewSettingsRegistry';
import type { ReviewSettingsState } from '../../../src/types/reviewSettings';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(trusted = true) {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'reviews-'));
  roots.push(homeDirectory);
  const platform = createNodePlatform();
  const fs = platform.env(homeDirectory);
  const source = { path: platform.path, fs, homeDirectory, environment: {} };
  const host = createHostConfigService(source);
  const workspace = createWorkspaceConfigService({
    ...source,
    workspaceRoot: join(homeDirectory, 'project'),
    reviewFeaturesTrusted: trusted,
  });
  const registry = createReviewSettingsRegistry();
  const descriptor = {
    id: 'goal',
    icon: 'target',
    order: 10,
    label: 'Goal',
    description: 'Check goals',
    defaultEnabled: false,
    selection: 'single',
    maxModels: 1,
    supportsWorkspace: true,
  } as const;
  const remove = registry.register(descriptor);
  registry.register({
    ...descriptor,
    id: 'code',
    selection: 'multiple',
    maxModels: 3,
    defaultEnabled: true,
    order: 20,
  });
  const models = ['p/a', 'p/b'];
  const requestApi = vi.fn(async () => Response.json({ models: models.map((value) => ({ value })) }));
  const configurationChanged = vi.fn();
  const open = (scope: 'workspace' | 'host', available = true) => {
    const api = createReviewSettingsApi({
      scope,
      path: platform.path,
      fs: () => (available ? fs : undefined),
      host: () => host,
      workspace: () => workspace,
      registry: () => registry,
      context: { requestApi, configurationChanged, onNotice: vi.fn() },
    });
    const send = async (body?: unknown) =>
      api.fetch(new Request('http://localhost/', body ? { method: 'PUT', body: JSON.stringify(body) } : {}));
    return {
      send,
      read: async () => (await send()).json() as Promise<ReviewSettingsState>,
      save: (changes: unknown, expectedHash = '') => send({ changes, expectedHash }),
    };
  };
  return { open, remove, configurationChanged, models, requestApi, host: open('host'), workspace: open('workspace') };
}
it('writes grouped native values once and isolates scope, reset and Automatic', async () => {
  const { host, workspace, configurationChanged } = fixture();
  const saved = await host.save([
    { id: 'goal', enabled: true, models: ['p/a'] },
    { id: 'code', models: ['p/a', 'p/b'] },
  ]);
  expect(saved.status).toBe(200);
  expect(configurationChanged).toHaveBeenCalledTimes(1);
  expect((await workspace.read()).features[0]?.effective).toEqual({
    enabled: true,
    models: ['p/a'],
    origins: { enabled: 'host', models: 'host' },
  });
  expect((await workspace.save([{ id: 'goal', models: [] }])).status).toBe(200);
  const local = await workspace.read();
  expect(local.features[0]?.effective).toMatchObject({ models: [], origins: { enabled: 'host', models: 'workspace' } });
  expect((await host.read()).features[0]?.effective.models).toEqual(['p/a']);
  expect((await workspace.save([{ id: 'goal', models: null }], local.hash)).status).toBe(200);
  expect((await workspace.read()).features[0]?.effective.models).toEqual(['p/a']);
});
it('protects one hash across concurrent writes', async () => {
  const { host, configurationChanged } = fixture();
  const results = await Promise.all([true, false].map((enabled) => host.save([{ id: 'goal', enabled }])));
  expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([200, 409]);
  expect(configurationChanged).toHaveBeenCalledTimes(1);
  expect(await results.find((r) => r.status === 409)?.json()).toEqual(await host.read());
});
it('rejects invalid batches before mutation or notification', async () => {
  const { host, remove, configurationChanged } = fixture();
  for (const item of [
    { id: 'goal', models: ['p/a', 'p/b'] },
    { id: 'goal', models: ['p/z'] },
    { id: 'goal', models: ['bad'] },
    { id: 'goal', enabled: 'true' },
    { id: 'goal', enabled: true, path: '/unsafe' },
    { id: 'code', models: ['p/a', 'p/a'] },
    { id: 'unknown', enabled: true },
    { id: 'goal' },
  ])
    expect((await host.save([item])).status).toBe(400);
  remove();
  expect(
    (
      await host.save([
        { id: 'code', enabled: true },
        { id: 'goal', enabled: true },
      ])
    ).status,
  ).toBe(400);
  expect(configurationChanged).not.toHaveBeenCalled();
  expect((await host.read()).hash).toBe('');
});
it('does not require a catalog to preserve or remove disconnected models', async () => {
  const { host, models, requestApi } = fixture();
  await host.save([{ id: 'code', models: [...models] }]);
  models.length = 0;
  for (const selection of [['p/a'], []])
    expect((await host.save([{ id: 'code', models: selection }], (await host.read()).hash)).status).toBe(200);
  expect(requestApi).toHaveBeenCalledTimes(1);
});
it('fails closed without workspace authority or a host filesystem', async () => {
  const { workspace, open } = fixture(false);
  expect((await workspace.read()).writable).toBe(false);
  expect((await workspace.save([{ id: 'goal', enabled: true }])).status).toBe(403);
  expect((await open('host', false).send()).status).toBe(503);
});

it('validates tier names and provider/id values in review settings schemas and rejects garbage', () => {
  for (const choice of ['fast', 'standard', 'strong', 'p/model', 'p/model:low']) {
    expect(
      Value.Check(ReviewSettingsWriteSchema, {
        expectedHash: '',
        changes: [{ id: 'goal', models: [choice] }],
      }),
    ).toBe(true);
    expect(
      Value.Check(ReviewSettingsPreviewRequestSchema, {
        enabled: true,
        trigger: 'artifact',
        models: [choice],
        fallbackModels: [],
      }),
    ).toBe(true);
  }
  for (const garbage of ['bad', 'FAST', 'provider/', '/model', 'a b/c', '']) {
    expect(
      Value.Check(ReviewSettingsWriteSchema, {
        expectedHash: '',
        changes: [{ id: 'goal', models: [garbage] }],
      }),
    ).toBe(false);
    expect(
      Value.Check(ReviewSettingsPreviewRequestSchema, {
        enabled: true,
        trigger: 'artifact',
        models: [garbage],
        fallbackModels: [],
      }),
    ).toBe(false);
  }
  expect(
    Value.Check(ReviewSettingsPreviewSchema, {
      normalizedDraft: { enabled: true, trigger: 'artifact', models: ['fast'], fallbackModels: ['standard'] },
      resolvedDestinations: ['fast', 'standard'],
      draftPolicyRevision: 'a'.repeat(64),
    }),
  ).toBe(true);
  expect(
    Value.Check(ReviewSettingsStateSchema, {
      scope: 'host',
      writable: true,
      hash: '',
      registryRevision: 1,
      features: [],
    }),
  ).toBe(true);
});

it('saves tier names without catalog lookup and resolves or expands story destinations', async () => {
  const homeDirectory = mkdtempSync(join(tmpdir(), 'reviews-tier-'));
  roots.push(homeDirectory);
  const platform = createNodePlatform();
  const fs = platform.env(homeDirectory);
  const host = createHostConfigService({ path: platform.path, fs, homeDirectory, environment: {} });
  const registry = createReviewSettingsRegistry();
  registry.register({
    id: 'goal',
    icon: 'target',
    order: 10,
    label: 'Goal',
    description: 'Check goals',
    defaultEnabled: false,
    selection: 'single',
    maxModels: 1,
    supportsWorkspace: true,
  });
  registry.register({
    id: 'story',
    icon: 'image',
    order: 30,
    label: 'Story',
    description: 'Check stories',
    defaultEnabled: false,
    selection: 'single',
    maxModels: 1,
    fallback: true,
    maxFallbackModels: 2,
    requiresInput: 'image',
    triggers: ['artifact', 'on-demand'],
    defaultTrigger: 'artifact',
    supportsWorkspace: false,
  });
  const requestApi = vi.fn(async () =>
    Response.json({
      models: [
        { value: 'p/vision', input: ['image'] },
        { value: 'p/text', input: ['text'] },
      ],
    }),
  );
  const mountBase = {
    scope: 'host' as const,
    path: platform.path,
    fs: () => fs,
    host: () => host,
    registry: () => registry,
    context: { requestApi, configurationChanged: vi.fn(), onNotice: vi.fn() },
  };
  const apiNoTiers = createReviewSettingsApi(mountBase);
  requestApi.mockResolvedValueOnce(Response.json({ error: 'down' }, { status: 503 }));
  const savedGoal = await apiNoTiers.fetch(
    new Request('http://localhost/', {
      method: 'PUT',
      body: JSON.stringify({ expectedHash: '', changes: [{ id: 'goal', enabled: true, models: ['fast'] }] }),
    }),
  );
  expect(savedGoal.status).toBe(200);

  const dupFallback = await apiNoTiers.fetch(
    new Request('http://localhost/', {
      method: 'PUT',
      body: JSON.stringify({
        expectedHash: ((await savedGoal.json()) as ReviewSettingsState).hash,
        changes: [{ id: 'story', enabled: true, models: ['fast'], fallbackModels: ['fast'] }],
      }),
    }),
  );
  expect(dupFallback.status).toBe(400);

  const previewNoTiers = await apiNoTiers.fetch(
    new Request('http://localhost/preview', {
      method: 'POST',
      body: JSON.stringify({ enabled: true, trigger: 'artifact', models: ['fast'], fallbackModels: ['standard'] }),
    }),
  );
  expect(previewNoTiers.status).toBe(200);
  expect(((await previewNoTiers.json()) as { resolvedDestinations: string[] }).resolvedDestinations).toEqual([
    'fast',
    'standard',
  ]);

  const apiWithTiers = createReviewSettingsApi({
    ...mountBase,
    modelTiers: () =>
      ({
        resolve: vi.fn(async ({ tier }) => ({
          choices:
            tier === 'fast'
              ? [
                  { model: 'p/text', source: { kind: 'tier', tier: 'fast' } },
                  { model: 'p/vision', source: { kind: 'tier', tier: 'fast' } },
                ]
              : [],
          skipped: [],
        })),
        report: vi.fn(),
        health: () => ({ now: 0, entries: [] }),
      }) as never,
  });
  const previewWithTiers = await apiWithTiers.fetch(
    new Request('http://localhost/preview', {
      method: 'POST',
      body: JSON.stringify({ enabled: true, trigger: 'artifact', models: ['fast'], fallbackModels: [] }),
    }),
  );
  expect(previewWithTiers.status).toBe(200);
  expect(((await previewWithTiers.json()) as { resolvedDestinations: string[] }).resolvedDestinations).toEqual([
    'p/vision',
  ]);
});
