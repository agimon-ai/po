import { bindBrowserTransport } from '@agimon-ai/po-web-security/browser';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  addPresetLayer,
  createPreset,
  deletePreset,
  renamePreset,
  removePresetLayer,
  listSettingsModels,
  listSettingsRepositories,
  readImageSettings,
  readPresetSettings,
  readRepositorySettings,
  readSettingsConfig,
  readDefaultThinking,
  readDefaultModel,
  readSettingsModels,
  readPinnedModels,
  readModelTiers,
  writeModelTiers,
  readModelHealth,
  clearModelHealth,
  readModelOverrides,
  clearModelOverrides,
  writeDefaultThinking,
  writeImageSettings,
  writePinnedModels,
  writePresetSettings,
  writeRepositorySelection,
  writeSettingsValue,
} from '../../src/web/lib/settingsApi';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function text(status: number, body: string): Response {
  return new Response(body, { status });
}

// An older host's body: only the legacy `global` hash.
const config = { repoRoot: '/repo', values: {}, hashes: { host: 'g', repository: 'r' } };
const view = { repoRoot: '/repo', values: {}, hashes: { host: 'g', repository: 'r' } };
const repositorySettings = {
  repository: { id: 'repo', root: '/repo', label: 'repo' },
  hash: 'hash',
  catalogs: { presets: [], domains: [], profiles: [] },
  selection: {
    preset: { origin: 'default' },
    domains: { origin: 'default' },
    profile: { origin: 'default' },
  },
};

function stubFetch(...responses: Array<Response | Error>): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn();
  for (const response of responses) {
    if (response instanceof Error) fetchMock.mockRejectedValueOnce(response);
    else fetchMock.mockResolvedValueOnce(response);
  }
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('settings API', () => {
  it('routes every settings read through the bound host, even when it is not sealed', async () => {
    const fallback = stubFetch(json(404, { error: 'wrong host' }));
    const repositories = [{ id: 'repo', root: '/repo', label: 'repo' }];
    const models = [{ value: 'provider/model', label: 'Model', group: 'Provider' }];
    const images = { autoResize: true, maxDimension: 1600, minDimension: 256, maxAllowedDimension: 4096 };
    const presets = { defaultPreset: 'minimal', presets: [], alwaysIncluded: [] };
    const hostFetch = vi
      .fn()
      .mockResolvedValueOnce(json(200, config))
      .mockResolvedValueOnce(json(200, { repositories }))
      .mockResolvedValueOnce(json(200, repositorySettings))
      .mockResolvedValueOnce(json(200, { models }))
      .mockResolvedValueOnce(json(200, images))
      .mockResolvedValueOnce(json(200, presets));
    const unbind = bindBrowserTransport({ fetch: hostFetch, active: () => false });
    try {
      await expect(readSettingsConfig('/repo', ['autocompact.enabled'], 'repo')).resolves.toEqual({
        ok: true,
        config: view,
      });
      await expect(listSettingsRepositories()).resolves.toEqual({ ok: true, repositories });
      await expect(readRepositorySettings('repo')).resolves.toEqual({ ok: true, settings: repositorySettings });
      await expect(listSettingsModels()).resolves.toEqual(models);
      await expect(readImageSettings()).resolves.toEqual({ ok: true, images });
      await expect(readPresetSettings()).resolves.toEqual({ ok: true, presets });
      expect(hostFetch.mock.calls.map(([path]) => path)).toEqual([
        '/api/workspaces/repo/settings?repoRoot=%2Frepo&key=autocompact.enabled',
        '/api/settings/repositories',
        '/api/workspaces/repo/settings/repository',
        '/api/plugins/po/models',
        '/api/settings/images',
        '/api/settings/presets',
      ]);
      expect(fallback).not.toHaveBeenCalled();
    } finally {
      unbind();
    }
  });
  it("reads and writes a paired computer's settings on that computer, never on this shell's host", async () => {
    const remote = '22222222-2222-4222-8222-222222222222';
    const local = vi.fn();
    const remoteFetch = vi
      .fn()
      .mockResolvedValueOnce(json(200, config))
      .mockResolvedValueOnce(json(200, config))
      .mockResolvedValueOnce(json(200, { models: [] }));
    const unbindLocal = bindBrowserTransport({ fetch: local, active: () => false });
    const unbindRemote = bindBrowserTransport({ fetch: remoteFetch, active: () => false }, remote);
    try {
      await expect(readSettingsConfig('', ['voice.mode'], undefined, remote)).resolves.toEqual({
        ok: true,
        config: view,
      });
      await expect(
        writeSettingsValue(
          { repoRoot: '', scope: 'host', keyPath: ['voice', 'mode'], value: 'live', expectedHash: 'g' },
          undefined,
          remote,
        ),
      ).resolves.toEqual({ ok: true, config: view });
      await expect(listSettingsModels(remote)).resolves.toEqual([]);
      expect(remoteFetch).toHaveBeenCalledTimes(3);
      expect(local).not.toHaveBeenCalled();
    } finally {
      unbindRemote();
      unbindLocal();
    }
  });
  it('reads selected config keys and accepts a configuration object', async () => {
    const fetchMock = stubFetch(json(200, config));

    await expect(
      readSettingsConfig('/repo with space', ['modes.main.model', 'voice.language'], 'repo'),
    ).resolves.toEqual({ ok: true, config: view });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/workspaces/repo/settings?repoRoot=%2Frepo+with+space&key=modes.main.model&key=voice.language',
      undefined,
    );
  });

  it('reports every config read failure shape', async () => {
    stubFetch(
      json(400, { error: 'bad key' }),
      json(503, { error: '' }),
      text(200, ''),
      text(200, 'not json'),
      new Error('offline'),
    );

    await expect(readSettingsConfig('/repo', [], 'repo')).resolves.toEqual({ ok: false, error: 'bad key' });
    await expect(readSettingsConfig('/repo', [], 'repo')).resolves.toEqual({
      ok: false,
      error: 'The hub answered 503.',
    });
    await expect(readSettingsConfig('/repo', [], 'repo')).resolves.toEqual({
      ok: false,
      error: 'The hub answered with no configuration.',
    });
    await expect(readSettingsConfig('/repo', [], 'repo')).resolves.toEqual({
      ok: false,
      error: 'The hub answered with no configuration.',
    });
    await expect(readSettingsConfig('/repo', [], 'repo')).resolves.toEqual({
      ok: false,
      error: 'The hub is unreachable.',
    });
  });

  it('writes values and distinguishes stale, rejected, malformed, and unreachable responses', async () => {
    const request = {
      repoRoot: '/repo',
      scope: 'host' as const,
      keyPath: ['voice', 'language'],
      value: 'en',
      expectedHash: 'old',
    };
    stubFetch(
      json(200, config),
      json(409, { error: 'changed', hash: 'new' }),
      json(409, {}),
      json(422, { error: 'invalid' }),
      text(200, ''),
      new Error('offline'),
    );

    await expect(writeSettingsValue(request)).resolves.toEqual({ ok: true, config: view });
    await expect(writeSettingsValue(request)).resolves.toEqual({
      ok: false,
      stale: true,
      error: 'changed',
      hash: 'new',
    });
    await expect(writeSettingsValue(request)).resolves.toEqual({
      ok: false,
      stale: true,
      error: 'The config changed since it was read.',
    });
    await expect(writeSettingsValue(request)).resolves.toEqual({ ok: false, stale: false, error: 'invalid' });
    await expect(writeSettingsValue(request)).resolves.toEqual({
      ok: false,
      stale: false,
      error: 'The hub answered with no configuration.',
    });
    await expect(writeSettingsValue(request)).resolves.toEqual({
      ok: false,
      stale: false,
      error: 'The hub is unreachable.',
    });
  });

  it('lists repositories and models, falling back to empty arrays for invalid responses', async () => {
    const repositories = [{ id: 'repo', root: '/repo', label: 'repo' }];
    const models = [{ value: 'provider/model', label: 'Model', group: 'Provider' }];
    stubFetch(
      json(200, { repositories }),
      json(500, { repositories }),
      json(200, []),
      json(200, {}),
      new Error('offline'),
      json(200, { models }),
      json(500, { models }),
      json(200, []),
      json(200, {}),
      new Error('offline'),
    );

    await expect(listSettingsRepositories()).resolves.toEqual({ ok: true, repositories });
    await expect(listSettingsRepositories()).resolves.toMatchObject({ ok: false });
    await expect(listSettingsRepositories()).resolves.toMatchObject({ ok: false });
    await expect(listSettingsRepositories()).resolves.toMatchObject({ ok: false });
    await expect(listSettingsRepositories()).resolves.toEqual({
      ok: false,
      error: 'The hub is unreachable.',
      offline: true,
    });
    await expect(listSettingsModels()).resolves.toEqual(models);
    await expect(listSettingsModels()).resolves.toEqual([]);
    await expect(listSettingsModels()).resolves.toEqual([]);
    await expect(listSettingsModels()).resolves.toEqual([]);
    await expect(listSettingsModels()).resolves.toEqual([]);
  });

  it('reads repository settings and reports rejected, malformed, and unreachable responses', async () => {
    const fetchMock = stubFetch(
      json(200, repositorySettings),
      json(404, { error: 'gone' }),
      text(200, ''),
      new Error('offline'),
    );

    await expect(readRepositorySettings('repo with space')).resolves.toEqual({
      ok: true,
      settings: repositorySettings,
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/repo%20with%20space/settings/repository', undefined);
    await expect(readRepositorySettings('repo')).resolves.toEqual({ ok: false, error: 'gone' });
    await expect(readRepositorySettings('repo')).resolves.toEqual({
      ok: false,
      error: 'The hub answered with no repository settings.',
    });
    await expect(readRepositorySettings('repo')).resolves.toEqual({ ok: false, error: 'The hub is unreachable.' });
  });

  it('writes repository selection across success and failure responses', async () => {
    const request = { repositoryId: 'repo', expectedHash: 'old', changes: { preset: 'copilot' } };
    stubFetch(json(200, repositorySettings), json(409, {}), text(200, ''), new Error('offline'));

    await expect(writeRepositorySelection(request)).resolves.toEqual({ ok: true, settings: repositorySettings });
    await expect(writeRepositorySelection(request)).resolves.toEqual({ ok: false, error: 'The hub answered 409.' });
    await expect(writeRepositorySelection(request)).resolves.toEqual({
      ok: false,
      error: 'The hub answered with no repository settings.',
    });
    await expect(writeRepositorySelection(request)).resolves.toEqual({ ok: false, error: 'The hub is unreachable.' });
  });

  it('reads and writes image settings across success and failure responses', async () => {
    const images = { autoResize: true, maxDimension: 1600, minDimension: 256, maxAllowedDimension: 4096 };
    stubFetch(
      json(200, images),
      json(503, { error: 'later' }),
      text(200, ''),
      new Error('offline'),
      json(200, images),
      json(422, {}),
      text(200, ''),
      new Error('offline'),
    );

    await expect(readImageSettings()).resolves.toEqual({ ok: true, images });
    await expect(readImageSettings()).resolves.toEqual({ ok: false, error: 'later' });
    await expect(readImageSettings()).resolves.toEqual({
      ok: false,
      error: 'The hub answered with no image settings.',
    });
    await expect(readImageSettings()).resolves.toEqual({ ok: false, error: 'The hub is unreachable.' });
    await expect(writeImageSettings({ autoResize: false })).resolves.toEqual({ ok: true, images });
    await expect(writeImageSettings({ maxDimension: 2000 })).resolves.toEqual({
      ok: false,
      error: 'The hub answered 422.',
    });
    await expect(writeImageSettings({})).resolves.toEqual({
      ok: false,
      error: 'The hub answered with no image settings.',
    });
    await expect(writeImageSettings({})).resolves.toEqual({ ok: false, error: 'The hub is unreachable.' });
  });

  it('sends the hash it read with a preset write and marks a moved file as a conflict', async () => {
    const presets = { defaultPreset: 'minimal', presets: [], alwaysIncluded: [], hash: 'h2' };
    const fetchMock = stubFetch(json(200, presets), json(409, { error: 'Your presets changed.', hash: 'h3' }));

    await expect(writePresetSettings({ defaultPreset: 'minimal', expectedHash: 'h1' })).resolves.toEqual({
      ok: true,
      presets,
    });
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      defaultPreset: 'minimal',
      expectedHash: 'h1',
    });
    await expect(writePresetSettings({ defaultPreset: 'minimal', expectedHash: 'h2' })).resolves.toEqual({
      ok: false,
      error: 'Your presets changed.',
      conflict: true,
      hash: 'h3',
    });
  });
});

describe('preset mutation clients', () => {
  it('routes all operations to the admitted scope and preserves the expected hash', async () => {
    const view = {
      defaultPreset: 'everyday',
      presets: [],
      alwaysIncluded: [],
      hash: 'next',
      writtenFile: '/repo/.po/presets.yaml',
    };
    const fetch = stubFetch(...Array.from({ length: 6 }, () => json(200, view)));
    const request = { scope: 'workspace:repo/one' as const, expectedHash: 'read', name: 'everyday' };
    await expect(createPreset({ ...request, description: 'Everyday.' })).resolves.toEqual({ ok: true, presets: view });
    await renamePreset({ ...request, newName: 'new' });
    await deletePreset(request);
    await addPresetLayer({ ...request, layer: 'shared', definition: { packages: ['po-help'] } });
    await removePresetLayer({ ...request, layer: 'shared' });
    await writePresetSettings({ scope: request.scope, expectedHash: 'read', defaultPreset: 'everyday' });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/workspaces/repo%2Fone/settings/presets/create',
      '/api/workspaces/repo%2Fone/settings/presets/rename',
      '/api/workspaces/repo%2Fone/settings/presets/delete',
      '/api/workspaces/repo%2Fone/settings/presets/add-layer',
      '/api/workspaces/repo%2Fone/settings/presets/remove-layer',
      '/api/workspaces/repo%2Fone/settings/presets',
    ]);
    for (const [, init] of fetch.mock.calls) {
      expect(init.method).toBe('PUT');
      expect(JSON.parse(init.body)).toMatchObject({ expectedHash: 'read', scope: request.scope });
    }
  });

  it('exposes stale hashes and blocked reference lists rather than discarding them', async () => {
    const references = [{ file: '/repo/.po/config.yaml', key: 'selection.preset' }];
    stubFetch(json(409, { error: 'Changed.', hash: 'current' }), json(422, { error: 'Referenced.', references }));
    const request = { scope: 'host' as const, name: 'everyday', expectedHash: 'old' };
    await expect(deletePreset(request)).resolves.toEqual({
      ok: false,
      conflict: true,
      error: 'Changed.',
      hash: 'current',
    });
    await expect(renamePreset({ ...request, newName: 'new' })).resolves.toEqual({
      ok: false,
      error: 'Referenced.',
      references,
    });
  });

  it('reads and writes the host pins, keeping only string refs and reporting the host error', async () => {
    const fetchMock = stubFetch(
      json(200, { models: ['a/one', 7] }),
      json(200, { models: ['a/one', 'b/two', null] }),
      json(400, { error: 'Choose models from a connected provider: x/y' }),
      new Error('offline'),
    );
    await expect(readPinnedModels()).resolves.toEqual({ ok: false, error: 'The hub answered 200.', status: 200 });
    await expect(writePinnedModels(['a/one', 'b/two'])).resolves.toEqual({ ok: true, models: ['a/one', 'b/two'] });
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/plugins/po/pinned-models');
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: 'PUT',
      body: JSON.stringify({ models: ['a/one', 'b/two'] }),
    });
    await expect(writePinnedModels(['x/y'])).resolves.toEqual({
      ok: false,
      error: 'Choose models from a connected provider: x/y',
      status: 400,
    });
    await expect(readPinnedModels()).resolves.toEqual({ ok: false, error: 'The hub is unreachable.' });
  });

  it('reads and writes model tiers with the expected snapshot, and clears a model health entry', async () => {
    const empty = { fast: { models: [] }, standard: { models: [] }, strong: { models: [] } };
    const next = { ...empty, fast: { models: ['a/fast'], thinking: 'low' } };
    const fetchMock = stubFetch(
      json(200, { tiers: empty }),
      json(200, { tiers: next }),
      json(409, { error: 'Model tiers changed. Reload and try again.' }),
      json(200, { now: 5, entries: [{ key: 'a', scope: 'provider', kind: 'billing', until: 9, error: 'credit' }] }),
      json(200, { now: 6, entries: [] }),
    );
    await expect(readModelTiers()).resolves.toEqual({ ok: true, tiers: empty });
    await expect(writeModelTiers(empty, next)).resolves.toEqual({ ok: true, tiers: next });
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: 'PUT',
      body: JSON.stringify({ tiers: next, expected: empty }),
    });
    await expect(writeModelTiers(empty, next)).resolves.toMatchObject({ ok: false, status: 409 });
    await expect(readModelHealth()).resolves.toMatchObject({ ok: true, now: 5, entries: [{ kind: 'billing' }] });
    await expect(clearModelHealth('a/fast')).resolves.toEqual({ ok: true, now: 6, entries: [] });
    expect(fetchMock.mock.calls[4]?.[0]).toBe('/api/plugins/po/model-health?model=a%2Ffast');
  });

  it('reads, sets and clears the host default thinking level', async () => {
    const fetchMock = stubFetch(json(200, { thinking: 'high' }), json(200, { thinking: null }), json(404, {}));
    await expect(readDefaultThinking()).resolves.toEqual({ ok: true, thinking: 'high' });
    await expect(writeDefaultThinking(null)).resolves.toEqual({ ok: true, thinking: null });
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/plugins/po/default-thinking');
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({ method: 'PUT', body: JSON.stringify({ thinking: null }) });
    await expect(readDefaultThinking()).resolves.toMatchObject({ ok: false });
  });

  it('routes workspace model settings to the workspace and reads or clears its overrides', async () => {
    const fetchMock = stubFetch(
      json(200, { thinking: 'low' }),
      json(200, { thinking: 'high' }),
      json(200, { fields: ['defaultThinking'] }),
      json(200, { fields: [] }),
      json(403, { error: 'Refused' }),
      new Error('offline'),
    );
    await expect(readDefaultThinking('repo one')).resolves.toEqual({ ok: true, thinking: 'low' });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/workspaces/repo%20one/plugins/po/default-thinking');
    await expect(writeDefaultThinking('high', 'repo one')).resolves.toEqual({ ok: true, thinking: 'high' });
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/workspaces/repo%20one/plugins/po/default-thinking');
    await expect(readModelOverrides('repo one')).resolves.toEqual({ ok: true, fields: ['defaultThinking'] });
    expect(fetchMock.mock.calls[2]?.[0]).toBe('/api/workspaces/repo%20one/plugins/po/model-overrides');
    await expect(clearModelOverrides('repo one')).resolves.toEqual({ ok: true, fields: [] });
    expect(fetchMock.mock.calls[3]?.[1]).toMatchObject({ method: 'DELETE' });
    await expect(readModelOverrides('repo one')).resolves.toEqual({ ok: false, status: 403, error: 'Refused' });
    await expect(clearModelOverrides('repo one')).resolves.toMatchObject({ ok: false });
  });
});

it.each([
  [() => readSettingsModels(), { models: {} }],
  [() => readSettingsModels(), { models: [{ value: 'p/m', label: null, group: 'P' }] }],
  [readDefaultModel, { model: 3 }],
  [readDefaultThinking, {}],
  [readPinnedModels, { models: ['p/m', false] }],
])('preserves malformed 200 and failed HTTP statuses', async (read, body) => {
  stubFetch(json(200, body), json(403, { error: 'Refused' }));
  await expect(read()).resolves.toMatchObject({ ok: false, status: 200 });
  await expect(read()).resolves.toEqual({ ok: false, status: 403, error: 'Refused' });
});
