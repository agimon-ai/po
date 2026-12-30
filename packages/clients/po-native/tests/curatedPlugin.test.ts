import type { CatalogLayer } from '@agimon-ai/po-web-dashboard/types';
import { expect, it } from 'vitest';

import { localEntries, nativeBuiltInSettings, pluginPageOf } from '../src/screens/localPlugins';

const installed = [
  { id: 'image-maker', packageName: '@agimon-ai/po-image-gen' },
  { id: 'domains', packageName: '@agimon-ai/po-domain' },
  { id: 'plan', packageName: '@agimon-ai/po-plan' },
];
const tiers = {
  '@agimon-ai/po-domain': 'foundation',
  '@agimon-ai/po-plan': 'mode',
  '@agimon-ai/po-image-gen': 'plugin',
} as const;
const layers: CatalogLayer[] = [
  {
    id: 'images',
    name: 'Images',
    category: 'design',
    description: '',
    icon: 'image',
    publisher: 'Po',
    tier: 'plugin',
    installed: true,
    installable: false,
    packages: ['@agimon-ai/po-image-gen'],
  },
];

it('moves only to a known plugin destination and keeps foundation and old-host settings in place', () => {
  expect(pluginPageOf({ pluginId: 'image-maker' }, installed, layers, tiers)).toBe('images');
  expect(pluginPageOf({ pluginId: 'domains', pluginPage: 'Domains' }, installed, layers, tiers)).toBeUndefined();
  expect(pluginPageOf({ pluginId: 'plan' }, installed, layers)).toBeUndefined();
  expect(pluginPageOf({ pluginId: 'plan' }, installed, undefined, tiers)).toBeUndefined();
  expect(pluginPageOf({ pluginId: 'plan' }, installed, layers, tiers)).toBe('local:plan');
  expect(
    localEntries(
      { installed, panels: [{ id: 'planning', pluginId: 'plan', label: 'Planning', detail: 'Plan storage' }] },
      layers,
      tiers,
    ),
  ).toMatchObject([{ id: 'local:plan', name: 'Planning', category: 'Built in' }]);
  expect(nativeBuiltInSettings(undefined)).toEqual([]);
  expect(nativeBuiltInSettings({ '@agimon-ai/po-mcp': 'default' }).map(({ id }) => id)).toEqual(['SettingsMcp']);
});
