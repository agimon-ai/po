import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readStoryConsent, PO_HOST_CONFIG_CONTRACT, PO_WORKSPACE_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { serverPlugin as configPlugin } from '@agimon-ai/po-config/extensions/server';
import type { PoApi, PoApiContext } from '@agimon-ai/po-core/packageApi';
import {
  PoServerScope,
  createHostServicesRegistry,
  PO_HOST_SERVICES_CONTRACT,
  type PoServerHostService,
} from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Value } from 'typebox/value';
import { expect, it, vi } from 'vitest';

import { serverPlugin } from '../../../generated/server';
import { PO_REVIEW_SETTINGS_REGISTRY_CONTRACT } from '../../../src/exports/reviewSettings';
import { ReviewSettingsPreviewSchema, ReviewSettingsStateSchema } from '../../../src/schemas/reviewSettings';
import type { ReviewSettingsPreview, ReviewSettingsState } from '../../../src/types/reviewSettings';

it('shares a host registry and fences Story review drafts and consent across mounted config and settings routes', async () => {
  const homeDirectory = await mkdtemp(join(tmpdir(), 'po-review-host-'));
  const workspaceRoot = join(homeDirectory, 'project');
  const platform = createNodePlatform({ homeDirectory });
  const source = { fs: platform.env(homeDirectory), homeDirectory, environment: {} };
  const apis = new Map<string, PoApi>();
  const host = (scope: 'host' | 'workspace') =>
    ({
      scope,
      context: { scope, homeDirectory, cwd: homeDirectory, workspaceRoot, environment: {}, onNotice: vi.fn() },
      registerApi(api: PoApi) {
        if (api.basePath === 'review-settings') apis.set(scope, api);
        return { mounted: true, dispose: () => apis.delete(scope) };
      },
      mounted: () => [],
      mountedChannels: () => [],
      registerChannel: () => ({ mounted: true, dispose: () => undefined }),
    }) as unknown as PoServerHostService;
  const root = await PoServerScope.open('host');
  try {
    const globalHost = host('host');
    const owners = createHostServicesRegistry({
      identify: (owner) => owner.scope,
      rank: (id) => (id === 'host' ? 0 : 1),
      open: async () => ({
        scope: root.service(),
        host: globalHost,
        provide: (contract, value) => root.bind(contract, value),
        dispose: async () => undefined,
      }),
      onNotice(message) {
        throw new Error(message);
      },
    });
    await root.serve({ host: globalHost, platform });
    await root.bind(PO_HOST_SERVICES_CONTRACT, owners);
    await root.install([configPlugin, serverPlugin]);
    const config = root.resolve(PO_HOST_CONFIG_CONTRACT)!;
    const workspace = await PoServerScope.open('workspace', root);
    try {
      await workspace.serve({ host: host('workspace'), platform });
      await workspace.install([configPlugin, serverPlugin]);
      expect(workspace.resolve(PO_WORKSPACE_CONFIG_CONTRACT)?.reviewFeaturesTrusted).not.toBe(true);
      await owners.reconcile();
      const registry = root.resolve(PO_REVIEW_SETTINGS_REGISTRY_CONTRACT)!;
      expect(workspace.resolve(PO_REVIEW_SETTINGS_REGISTRY_CONTRACT)).toBe(registry);
      const remove = registry.register({
        id: 'third',
        order: 30,
        icon: 'shield',
        label: 'Third',
        description: 'Additional review',
        defaultEnabled: false,
        selection: 'single',
        maxModels: 1,
        supportsWorkspace: true,
      });
      const models = ['p/a', 'p/b', 'p/c'];
      const beforeCatalog = vi.fn<() => Promise<void>>();
      const start = async (scope: 'workspace' | 'host') => {
        const api = apis.get(scope)!;
        expect(api.basePath).toBe('review-settings');
        return api.start({
          scope,
          workspaceRoot,
          workspaceId: 'project',
          requestApi: async () => {
            await beforeCatalog();
            return Response.json({
              models: [{ value: 'p/text', input: ['text'] }, ...models.map((value) => ({ value, input: ['image'] }))],
            });
          },
          onNotice: vi.fn(),
        } as unknown as PoApiContext);
      };
      const a = await start('host');
      const b = await start('workspace');
      const result = await a.fetch(
        new Request('http://localhost/', {
          method: 'PUT',
          body: JSON.stringify({ expectedHash: '', changes: [{ id: 'third', enabled: true }] }),
        }),
      );
      expect(result.status).toBe(200);
      const read = async () => (await b.fetch(new Request('http://localhost/'))).json();
      expect(await read()).toMatchObject({
        scope: 'workspace',
        features: [{ descriptor: { id: 'third' }, effective: { enabled: true, origins: { enabled: 'host' } } }],
      });
      remove();
      expect(await read()).toMatchObject({ features: [] });
      registry.register({
        id: 'story',
        interactionCoverage: async () => {
          throw new Error('Missing Chromium');
        },
        label: 'Story',
        description: 'Story review',
        order: 30,
        icon: 'image',
        defaultEnabled: false,
        selection: 'single',
        maxModels: 1,
        supportsWorkspace: true,
        requiresInput: 'image',
        fallback: true,
        maxFallbackModels: 2,
        triggers: ['artifact', 'on-demand'],
        defaultTrigger: 'artifact',
      });
      const draft = { enabled: true, models: [], fallbackModels: ['p/b'], trigger: 'on-demand' };
      const preview = (body: unknown, api = a) =>
        api.fetch(new Request('http://localhost/preview', { method: 'POST', body: JSON.stringify(body) }));
      const state = async () => (await (await a.fetch(new Request('http://localhost/'))).json()) as ReviewSettingsState;
      const put = async (change: unknown, expectedDraftPolicyRevision?: string, api = a) =>
        api.fetch(
          new Request('http://localhost/', {
            method: 'PUT',
            body: JSON.stringify({
              expectedHash: (await state()).hash,
              expectedDraftPolicyRevision,
              changes: [change],
            }),
          }),
          { issuer: 'issuer', subject: 'person' },
        );
      await mkdir(join(workspaceRoot, '.po'), { recursive: true });
      await writeFile(
        join(workspaceRoot, '.po/config.yaml'),
        'review: {features: {story: {enabled: true, models: [p/repo]},goal: {enabled: true},code: {enabled: false}}}',
      );
      const workspaceConfig = workspace.resolve(PO_WORKSPACE_CONFIG_CONTRACT)!;
      expect((await workspaceConfig.merged()).review?.features).toEqual({ third: { enabled: true } });
      expect(await read()).toMatchObject({ features: [{ effective: { enabled: false, models: [] } }] });
      const before = await state();
      expect(before.features[0]).toMatchObject({ consentStatus: 'disabled', interactionCoverage: 'unsupported' });
      for (const invalid of [
        { models: ['p/text'] },
        { fallbackModels: ['p/text'] },
        { fallbackModels: ['p/absent'] },
        { models: ['p/b'] },
        { fallbackModels: ['p/b', 'p/b'] },
      ])
        expect((await preview({ ...draft, ...invalid })).status).toBe(400);
      models.unshift('provider/model@20250101');
      expect(Value.Check(ReviewSettingsStateSchema, await state())).toBe(true);
      const proposal = (await (await preview(draft)).json()) as ReviewSettingsPreview;
      expect(Value.Check(ReviewSettingsPreviewSchema, proposal)).toBe(true);
      models.shift();
      expect(proposal.interactionCoverage).toBe('unsupported');
      expect(proposal.resolvedDestinations).toEqual(['p/a', 'p/b']);
      expect(await state()).toEqual(before);
      const repo = (await (await preview(draft, b)).json()) as ReviewSettingsPreview;
      expect(repo.draftPolicyRevision).not.toBe(proposal.draftPolicyRevision);
      const change = { id: 'story', ...draft };
      expect((await put(change, repo.draftPolicyRevision, b)).status).toBe(403);
      expect((await put(change)).status).toBe(400);
      models.shift();
      const drift = await put(change, proposal.draftPolicyRevision);
      expect(drift.status).toBe(409);
      const fresh = (await drift.json()) as ReviewSettingsPreview;
      expect(fresh.resolvedDestinations).toEqual(['p/c', 'p/b']);
      expect((await state()).hash).toBe(before.hash);
      expect((await put(change, fresh.draftPolicyRevision)).status).toBe(200);
      expect(await readStoryConsent(source.fs, config, platform.path)).toMatchObject({
        confirmedBy: JSON.stringify(['issuer', 'person', null]),
        authorizedPrimary: 'p/c',
        automaticResolvedPrimary: 'p/c',
        authorizedFallbacks: ['p/b'],
        trigger: 'on-demand',
      });
      expect(await read()).toMatchObject({
        writable: false,
        features: [
          {
            consentStatus: 'confirmed',
            effective: { origins: { enabled: 'host', models: 'host', trigger: 'host', fallbackModels: 'host' } },
          },
        ],
      });
      models.length = 0;
      expect((await state()).features[0]).toMatchObject({
        consentStatus: 'needs-confirmation',
        effective: { fallbackModels: ['p/b'] },
      });
      models.push('p/b', 'p/c');
      await appendFile(config.path, '# external change\n');
      expect(await readStoryConsent(source.fs, config, platform.path)).toBeUndefined();
      expect((await state()).features[0]?.consentStatus).toBe('needs-confirmation');
      models.length = 0;
      const off = (await (await preview({ ...draft, enabled: false })).json()) as ReviewSettingsPreview;
      expect((await put({ id: 'story', enabled: false }, off.draftPolicyRevision)).status).toBe(200);
      const reset = (await (
        await preview({ enabled: false, trigger: 'artifact', models: [], fallbackModels: [] })
      ).json()) as ReviewSettingsPreview;
      expect(
        (
          await put(
            { id: 'story', enabled: null, models: null, trigger: null, fallbackModels: null },
            reset.draftPolicyRevision,
          )
        ).status,
      ).toBe(200);
      expect((await state()).features[0]).toMatchObject({
        consentStatus: 'disabled',
        effective: {
          origins: { enabled: 'default', models: 'default', trigger: 'default', fallbackModels: 'default' },
        },
      });
      models.push('p/a', 'p/b');
      const initial = (await (
        await preview({ enabled: true, trigger: 'artifact', models: [], fallbackModels: [] })
      ).json()) as ReviewSettingsPreview;
      const concurrent = 'review: {features: {story: {trigger: on-demand, models: [p/b], fallbackModels: [p/a]}}}';
      // put() reads state first. Race the write during the PUT's own catalog lookup.
      beforeCatalog.mockResolvedValueOnce(undefined).mockImplementationOnce(() => writeFile(config.path, concurrent));
      const conflict = await put({ id: 'story', enabled: true, trigger: null }, initial.draftPolicyRevision);
      expect(conflict.status).toBe(409);
      const rebased = { enabled: true, trigger: 'artifact', models: ['p/b'], fallbackModels: ['p/a'] };
      expect(await conflict.json()).toEqual(await (await preview(rebased)).json());
      expect((await config.read()).text).toBe(concurrent);
      const connected = (await (await preview(rebased)).json()) as ReviewSettingsPreview;
      expect(connected.resolvedDestinations).toEqual(['p/b', 'p/a']);
      models.pop();
      const unavailable = (await (await preview(rebased)).json()) as ReviewSettingsPreview;
      expect(unavailable.normalizedDraft).toEqual(rebased);
      expect(unavailable.resolvedDestinations).toEqual([]);
      const stale = await put({ id: 'story', ...rebased }, connected.draftPolicyRevision);
      expect(stale.status).toBe(409);
      expect(await stale.json()).toEqual(unavailable);
      expect((await config.read()).text).toBe(concurrent);
      a.close();
      b.close();
    } finally {
      await workspace.dispose();
    }
  } finally {
    await root.dispose();
    await rm(homeDirectory, { recursive: true, force: true });
  }
});
