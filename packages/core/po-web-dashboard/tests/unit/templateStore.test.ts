import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SettingsConfigView } from '../../src/types/settings';
import { readSettingsConfig, writeSettingsValue } from '../../src/web/lib/settingsApi';
import { checkTemplateGraphics } from '../../src/web/lib/templateGraphics';
import {
  configuredTemplate,
  ensureTemplateConfiguration,
  refreshTemplateConfiguration,
  saveBackdropDefault,
  saveTemplateDefault,
  templateStore,
} from '../../src/web/stores/templateStore';

vi.mock('../../src/web/lib/transport', () => ({ onHubConnected: () => () => {} }));
vi.mock('../../src/web/lib/templateGraphics', () => ({ checkTemplateGraphics: vi.fn() }));
const graphicsTemplate = { id: 'outback', pluginId: 'plugin', graphics: 'webgl2-v1', app: () => null };
vi.mock('../../src/web/lib/pluginRegistry', () => ({
  hostWebTemplateCatalog: () => ({ templates: [{ id: 'available' }, graphicsTemplate], diagnostics: [] }),
  webPluginRegistryRevision: () => 1,
  hostSlotFills: () => [{ pluginId: 'acme', id: 'stars' }],
}));
vi.mock('../../src/web/lib/settingsApi', () => ({ readSettingsConfig: vi.fn(), writeSettingsValue: vi.fn() }));

function config(value = 'available', repoRoot = ''): SettingsConfigView {
  return {
    repoRoot,
    values: { 'web.template': { value, origin: 'host', scope: 'host' } },
    hashes: { host: 'global-hash', repository: 'repo-hash' },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  templateStore.setState(() => ({}));
  vi.mocked(readSettingsConfig).mockResolvedValue({ ok: true, config: config() });
  vi.mocked(writeSettingsValue).mockResolvedValue({ ok: true, config: config() });
});

describe('template configuration cache', () => {
  it('shares initial requests per scope and reuses resolved configuration', async () => {
    let finish!: (value: Awaited<ReturnType<typeof readSettingsConfig>>) => void;
    vi.mocked(readSettingsConfig).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const first = ensureTemplateConfiguration('one');
    expect(ensureTemplateConfiguration('one')).toBe(first);
    await ensureTemplateConfiguration('two');
    expect(readSettingsConfig).toHaveBeenCalledTimes(2);
    finish({ ok: true, config: config('chosen') });
    await first;
    await ensureTemplateConfiguration('one');
    expect(readSettingsConfig).toHaveBeenCalledTimes(2);
    expect(configuredTemplate(templateStore.state['workspace:one']!)).toBe('chosen');
  });

  it('settles a rejected initial read and permits retry', async () => {
    vi.mocked(readSettingsConfig).mockRejectedValueOnce(new Error('settings disconnected'));
    await ensureTemplateConfiguration();
    expect(templateStore.state.host).toMatchObject({ loading: false, error: 'settings disconnected' });
    await ensureTemplateConfiguration();
    expect(templateStore.state.host).toMatchObject({ loading: false, error: undefined });
    expect(configuredTemplate(templateStore.state.host!)).toBe('available');
  });

  it('keeps independent workspace responses and ignores an older overlapping read', async () => {
    let finish: ((value: Awaited<ReturnType<typeof readSettingsConfig>>) => void) | undefined;
    vi.mocked(readSettingsConfig).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const stale = refreshTemplateConfiguration('one');
    vi.mocked(readSettingsConfig).mockResolvedValueOnce({ ok: true, config: config('new') });
    await refreshTemplateConfiguration('one');
    finish?.({ ok: true, config: config('old') });
    await stale;
    await refreshTemplateConfiguration('two');
    expect(configuredTemplate(templateStore.state['workspace:one']!)).toBe('new');
    expect(configuredTemplate(templateStore.state['workspace:two']!)).toBe('available');
  });

  it('retains the last good configuration during a network error', async () => {
    await refreshTemplateConfiguration();
    vi.mocked(readSettingsConfig).mockResolvedValueOnce({ ok: false, error: 'offline' });
    await refreshTemplateConfiguration();
    expect(configuredTemplate(templateStore.state.host!)).toBe('available');
    expect(templateStore.state.host?.error).toBe('offline');
  });

  it('writes the template choice to host config with the read file hash', async () => {
    await refreshTemplateConfiguration();
    expect(await saveTemplateDefault('available')).toBe(true);
    expect(writeSettingsValue).toHaveBeenCalledWith(
      {
        repoRoot: '',
        scope: 'host',
        keyPath: ['web', 'template'],
        value: 'available',
        expectedHash: 'global-hash',
      },
      undefined,
    );
  });

  it('routes qualified reads to the paired host without sharing local cache entries', async () => {
    const host = '11111111-2222-3333-4444-555555555555';
    const remote = host + '/one';
    vi.mocked(readSettingsConfig).mockResolvedValueOnce({ ok: false, error: 'offline' });
    await refreshTemplateConfiguration(remote);
    await refreshTemplateConfiguration('one');
    expect(readSettingsConfig).toHaveBeenCalledWith('', ['web.template', 'web.backdrop'], 'one', host);
    expect(templateStore.state['workspace:' + remote]?.error).toBe('offline');
    expect(templateStore.state['workspace:one']?.error).toBeUndefined();
  });

  it('refuses a withdrawn template and never retries a conflicting write', async () => {
    await refreshTemplateConfiguration();
    expect(await saveTemplateDefault('missing')).toBe(false);
    expect(writeSettingsValue).not.toHaveBeenCalled();
    vi.mocked(writeSettingsValue).mockResolvedValueOnce({ ok: false, stale: true, error: 'Config changed' });
    expect(await saveTemplateDefault('available')).toBe(false);
    expect(writeSettingsValue).toHaveBeenCalledTimes(1);
    expect(templateStore.state.host?.error).toBe('Config changed');
    expect(await saveTemplateDefault(null)).toBe(false);
    expect(writeSettingsValue).toHaveBeenCalledTimes(1);
    await refreshTemplateConfiguration();
    expect(await saveTemplateDefault(null)).toBe(true);
  });

  it('clears a default with null and refreshes inherited workspace configurations', async () => {
    await refreshTemplateConfiguration();
    await refreshTemplateConfiguration('one');
    expect(await saveTemplateDefault(null)).toBe(true);
    expect(writeSettingsValue).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'host', value: null, expectedHash: 'global-hash' }),
      undefined,
    );
    expect(readSettingsConfig).toHaveBeenLastCalledWith('', ['web.template', 'web.backdrop'], 'one');
  });

  it('saves an installed backdrop or none to web.backdrop and refuses one that is not installed', async () => {
    await refreshTemplateConfiguration();
    expect(await saveBackdropDefault('gone/away')).toBe(false);
    expect(templateStore.state.host?.error).toBe('That backdrop is no longer available in this composition.');
    expect(await saveBackdropDefault('acme/stars')).toBe(true);
    expect(await saveBackdropDefault('none')).toBe(true);
    expect(writeSettingsValue).toHaveBeenCalledTimes(2);
    for (const value of ['acme/stars', 'none'])
      expect(writeSettingsValue).toHaveBeenCalledWith(
        expect.objectContaining({ keyPath: ['web', 'backdrop'], value }),
        undefined,
      );
  });
});

it('checks each graphics write, rejects a stale owner, replaced app or config, and never gates reset', async () => {
  await ensureTemplateConfiguration();
  vi.mocked(checkTemplateGraphics).mockResolvedValue('unsupported');
  expect(await saveTemplateDefault('outback')).toBe(false);
  vi.mocked(checkTemplateGraphics).mockResolvedValue('ready');
  let current = true;
  const stale = saveTemplateDefault('outback', () => current);
  current = false;
  expect(await stale).toBe(false);
  const replaced = saveTemplateDefault('outback');
  graphicsTemplate.app = () => null;
  expect(await replaced).toBe(false);
  const refreshed = saveTemplateDefault('outback');
  await refreshTemplateConfiguration();
  expect(await refreshed).toBe(false);
  expect(writeSettingsValue).not.toHaveBeenCalled();
  expect(await saveTemplateDefault('outback')).toBe(true);
  expect(await saveTemplateDefault(null)).toBe(true);
  expect(writeSettingsValue).toHaveBeenCalledTimes(2);
  expect(checkTemplateGraphics).toHaveBeenCalledTimes(5);
});
