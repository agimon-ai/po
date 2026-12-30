import { t } from '@agimon-ai/po-core/web';

import type { PluginScope } from '../../../types/plugins';
import type { PresetLayerRequest, PresetScope, SettingsPresetsView } from '../../../types/settings';
import type { pluginsSearch } from '../../stores/settingsReturnStore';

export type StoreDestination = { kind: 'local'; scope: PluginScope } | { kind: 'library'; organizationId: string };

/** Only the admitted library can be opened. Never reinterpret an unavailable library as local. */
export function destinationLink(
  destination: StoreDestination,
  search: ReturnType<typeof pluginsSearch>,
  activeOrganizationId?: string,
) {
  if (destination.kind === 'library') {
    if (!activeOrganizationId || activeOrganizationId !== destination.organizationId) return undefined;
    return { to: '/plugins', search: { ...search, tab: 'library' } } as const;
  }
  if (destination.scope.kind === 'workspace' && !search.workspace) return undefined;
  return {
    to: '/plugins',
    search: { ...search, scope: destination.scope.kind, tab: search.tab === 'library' ? 'installed' : search.tab },
  } as const;
}

/** Interpret the hash without replacing history or losing the legacy focus on a Settings return. */
export function detailLocation(pluginId: string, hash?: string) {
  const anchor = hash?.replace(/^#/, '');
  if (anchor === 'settings' || anchor === 'technical') return { tab: anchor } as const;
  if (anchor === 'presets' || (anchor === 'domains' && pluginId.startsWith('ext:')))
    return { tab: 'technical', focus: anchor } as const;
  return { tab: 'information' } as const;
}

/** Resolve against the reviewed snapshot. Only the local revision advances between removals. */
export function presetTarget(
  scope: PresetScope,
  view: SettingsPresetsView,
  requested: string,
  expectedHash = view.hash,
): { ok: true; value: Omit<PresetLayerRequest, 'layer' | 'definition'> } | { ok: false; error: string } {
  const name = requested === '' ? view.defaultPreset : requested;
  const preset = view.presets.find((item) => item.name === name);
  if (!name || !preset || typeof expectedHash !== 'string')
    return {
      ok: false,
      error: t('webDashboard.plugins.presetUnavailable', 'Reload Plugins to review the current presets.'),
    };
  const value = { scope, name, expectedHash };
  if (scope === 'host' || !preset.inherited) return { ok: true, value };
  if (view.supportsExpectedHostHash !== true || typeof view.hostHash !== 'string')
    return {
      ok: false,
      error: t(
        'webDashboard.plugins.overrideUnsupported',
        'Update Po on this computer to change inherited presets in this workspace.',
      ),
    };
  return { ok: true, value: { ...value, expectedHostHash: view.hostHash } };
}
