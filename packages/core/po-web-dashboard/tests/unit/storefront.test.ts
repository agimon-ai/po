import { describe, expect, it, vi } from 'vitest';

import { destinationLink, detailLocation, presetTarget } from '../../src/web/features/plugins/storefront';
import { readExternalPlugins, startInstall } from '../../src/web/lib/pluginMarketplaceApi';
import { removePresetLayer } from '../../src/web/lib/settingsApi';
import { classifySettingsOrigin, settingsReturnLink } from '../../src/web/stores/settingsReturnStore';

const wire = vi.hoisted(() => vi.fn());
vi.mock('@agimon-ai/po-web-security/browser', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-web-security/browser')>()),
  browserTransport: { fetch: wire },
  fetchWithStepUp: wire,
}));

const search = { workspace: 'repo', scope: 'workspace', q: 'make', category: 'Create', preset: 'Daily' } as const;
describe('storefront navigation', () => {
  it.each([undefined, 'installed', 'discover', 'presets', 'library'])('round trips the %s catalog', (tab) => {
    const query = tab ? { ...search, tab } : search;
    const origin = classifySettingsOrigin({ pathname: '/plugins', search: query });
    expect(settingsReturnLink(origin!)).toMatchObject({ to: '/plugins', search: query });
  });
  it.each([
    ['image-gen', '', 'information'],
    ['image-gen', '#information', 'information'],
    ['image-gen', '#technical', 'technical'],
    ['local:owner', 'settings', 'settings'],
    ['image-gen', '#presets', 'technical', 'presets'],
    ['ext:alpha/beta', '#domains', 'technical', 'domains'],
    ['local:owner', 'domains', 'information'],
    ['image-gen', '#unknown', 'information'],
  ] as const)('interprets %s %s without rewriting return links', (pluginId, hash, tab, focus?: string) => {
    const origin = classifySettingsOrigin({ pathname: '/plugins/' + encodeURIComponent(pluginId), search, hash });
    const link = settingsReturnLink(origin!);
    expect(link).toMatchObject({
      to: '/plugins/$pluginId',
      params: { pluginId },
      search,
      hash: hash.replace(/^#/, '') || undefined,
    });
    expect(detailLocation(pluginId, hash)).toEqual({ tab, focus });
  });
  it('refuses an unavailable library or missing workspace instead of falling back to User', () => {
    const library = { kind: 'library', organizationId: 'org' } as const;
    expect(destinationLink(library, search, 'other')).toBeUndefined();
    expect(destinationLink(library, search, 'org')).toEqual({ to: '/plugins', search: { ...search, tab: 'library' } });
    const local = { kind: 'local', scope: { kind: 'workspace', label: 'repo', host: 'Mac' } } as const;
    expect(destinationLink(local, {})).toBeUndefined();
    expect(destinationLink(local, { ...search, tab: 'library' })).toMatchObject({
      search: { ...search, tab: 'installed' },
    });
  });
});

it.each([404, 403, 503])('does not hide workspace plugin-settings %s', async (status) => {
  wire.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Unavailable' }), { status }));
  expect(await readExternalPlugins('repo')).toEqual({ ok: false, error: 'Unavailable' });
});
it('allows a missing optional host plugin-settings mount', async () => {
  wire.mockResolvedValueOnce(new Response(null, { status: 404 }));
  expect(await readExternalPlugins()).toEqual({ ok: true, value: { plugins: [], domains: [] } });
});
it('sends the same two revisions for named install and removal, even with an absent workspace file', async () => {
  const view = {
    defaultPreset: 'Daily',
    hash: '',
    hostHash: 'host',
    supportsExpectedHostHash: true,
    alwaysIncluded: [],
    presets: [{ name: 'Daily', description: '', layers: [], inherited: true }],
  };
  const target = presetTarget('workspace:repo', view, 'Daily');
  if (!target.ok) throw new Error(target.error);
  expect(presetTarget('workspace:repo', view, '')).toEqual(target);
  expect(presetTarget('workspace:repo', view, 'gone').ok).toBe(false);
  expect(presetTarget('workspace:repo', { ...view, hostHash: undefined }, 'Daily').ok).toBe(false);
  const request = { ...target.value, layer: 'image-gen' };
  wire
    .mockClear()
    .mockResolvedValueOnce(Response.json({ id: 'id', state: 'queued' }))
    .mockResolvedValueOnce(Response.json(view));
  expect((await startInstall(request)).ok).toBe(true);
  expect((await removePresetLayer(request)).ok).toBe(true);
  expect(wire).toHaveBeenCalledTimes(2);
  for (const [, init] of wire.mock.calls)
    expect(JSON.parse(init.body)).toEqual({
      scope: 'workspace:repo',
      name: 'Daily',
      layer: 'image-gen',
      expectedHash: '',
      expectedHostHash: 'host',
    });
});
