import type { PluginEntry } from '@agimon-ai/po-web-dashboard/types';
import type { ReactElement, ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ Pressable: 'Pressable', ScrollView: 'ScrollView', Text: 'Text', View: 'View' }));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => new Proxy({}, { get: () => ({}) }), hairlineWidth: 1 },
}));
vi.mock('@agimon-ai/po-core/native', () => {
  const t = (_key: string, fallback: string, values: Record<string, string> = {}) =>
    fallback.replace(/\{(\w+)\}/g, (_match, name: string) => values[name] ?? '');
  return { t, useT: () => t };
});
vi.mock('@agimon-ai/po-native-components', () => {
  const part = (name: string) => name;
  return {
    AlertIcon: part('AlertIcon'),
    BoxIcon: part('BoxIcon'),
    BranchIcon: part('BranchIcon'),
    Button: part('Button'),
    CheckIcon: part('CheckIcon'),
    EmptyState: part('EmptyState'),
    fontOf: () => 'sans',
    GlobeIcon: part('GlobeIcon'),
    ImageIcon: part('ImageIcon'),
    InfoStrip: part('InfoStrip'),
    Input: part('Input'),
    MessageIcon: part('MessageIcon'),
    MonitorIcon: part('MonitorIcon'),
    PaletteIcon: part('PaletteIcon'),
    Panel: part('Panel'),
    SearchIcon: part('SearchIcon'),
    SegmentedControl: part('SegmentedControl'),
    Spinner: part('Spinner'),
    StatusBadge: part('StatusBadge'),
    Tabs: part('Tabs'),
    TabsList: part('TabsList'),
    TabsTrigger: part('TabsTrigger'),
    TabsContent: part('TabsContent'),
    TabBadge: part('TabBadge'),
    TaskIcon: part('TaskIcon'),
    UsersIcon: part('UsersIcon'),
  };
});
vi.mock('../src/screens/SettingsScreen', () => ({ Group: 'Group', Row: 'Row', SectionPage: 'SectionPage' }));
vi.mock('../src/screens/SettingsFields', () => ({ StateRow: 'StateRow', SwitchRow: 'SwitchRow' }));

const { PluginDetailScreen } = await import('../src/screens/PluginDetailScreen');
const { PluginCatalogScreen } = await import('../src/screens/PluginCatalogScreen');

type Node = ReactElement<{
  children?: ReactNode;
  label?: string;
  defaultValue?: string;
  value?: string;
  accessibilityLabel?: string;
  onPress?: () => void;
}>;

function walk(node: ReactNode, visit: (element: Node) => void): void {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  if (node === null || typeof node !== 'object') return;
  const element = node as Node;
  visit(element);
  walk(element.props.children, visit);
}

const noop = () => undefined;

const curated: PluginEntry = {
  id: 'team',
  name: 'Team',
  description: 'Agents that work together',
  category: 'Productivity',
  icon: 'users',
  publisher: 'Po',
  source: 'po',
  install: 'installed',
  setup: 'none',
  inPresets: [],
};
const local: PluginEntry = {
  ...curated,
  id: 'local:notes',
  localPluginId: 'notes',
  name: 'Notes',
  description: 'Private notes',
  category: 'Local plugins',
  publisher: '',
};

function detail(plugin: PluginEntry, settings?: ReactNode, initialTab?: 'settings') {
  return PluginDetailScreen({
    plugin,
    scope: { kind: 'host', label: 'Mac', host: 'Mac' },
    destination: 'Joins Everyday (host default)',
    presets: [{ name: 'Everyday', description: '', pluginIds: [], isDefault: true }],
    adds: [],
    initialTab,
    ...(settings === undefined ? {} : { settings }),
    onInstall: noop,
    onTurnOn: noop,
    onTurnOff: noop,
    onChangeDestination: noop,
    onSetUp: noop,
    onRetrySetup: noop,
    onTogglePreset: noop,
    onOpenPreset: noop,
    onManageDomains: noop,
  });
}

function detailGroups(plugin: PluginEntry, settings?: ReactNode): string[] {
  const labels: string[] = [];
  walk(detail(plugin, settings) as ReactNode, (element) => {
    if (element.type === 'Group' && element.props.label !== undefined) labels.push(element.props.label);
  });
  return labels;
}

function detailMeta(plugin: PluginEntry): unknown {
  let meta: unknown;
  walk(detail(plugin) as ReactNode, (element) => {
    const style = (element.props as { style?: unknown }).style;
    if (element.type === 'Text' && style !== undefined && meta === undefined && element.props.children !== plugin.name)
      meta = element.props.children;
  });
  return meta;
}

describe('PluginDetailScreen for a local plugin', () => {
  it('offers its settings pages and no install, setup, preset or publisher rows', () => {
    expect(detailGroups(local, 'panel rows')).toEqual(['Preferences']);
  });

  it('names its category in place of a byline, since it has no publisher', () => {
    expect(detailMeta(local)).toBe('Local plugins');
    expect(detailMeta(curated)).toBe('By Po · Productivity');
  });

  it('keeps the whole curated screen for a catalog plugin', () => {
    expect(detailGroups(curated, 'panel rows')).toEqual(['Status', 'About', 'Preferences', 'In presets']);
  });
});

function catalog(
  plugin: PluginEntry,
  onOpen = noop as (plugin: PluginEntry, tab?: 'settings') => void,
  offline = false,
) {
  return PluginCatalogScreen({
    plugins: [plugin],
    categories: [],
    category: 'All',
    onCategoryChange: noop,
    query: '',
    onQueryChange: noop,
    scope: { kind: 'host', label: 'Mac', host: 'Mac' },
    scopes: [],
    onScopeChange: noop,
    destination: 'Joins Everyday (host default)',
    status: 'ready',
    onOpen,
    offline,
    onInstall: noop,
    onTurnOn: noop,
  });
}

function catalogState(plugin: PluginEntry): ReactNode {
  const rows: Node[] = [];
  walk(catalog(plugin), (element) => {
    if (typeof element.type === 'function' && element.type.name === 'RowState') rows.push(element);
  });
  const row = rows[0] as unknown as { type: (props: unknown) => ReactNode; props: unknown };
  return row.type(row.props);
}

describe('PluginCatalogScreen row for a local plugin', () => {
  it('shows no Turn on or Install button, which would act on a layer it does not have', () => {
    expect(catalogState(local)).toBeNull();
  });

  it('still offers Turn on for an installed catalog plugin that is in no preset', () => {
    expect((catalogState(curated) as Node).props.children).toBe('Turn on');
  });
});

it('opens the settings tab from a separate attention control without changing On', () => {
  const plugin = { ...curated, attention: 1, inPresets: ['Everyday'] };
  const open = vi.fn();
  for (const offline of [false, true]) {
    const actions: Node[] = [];
    walk(catalog(plugin, open, offline), (element) => {
      if (element.props.accessibilityLabel === '1 item needs attention in Team') actions.push(element);
    });
    expect(actions).toHaveLength(offline ? 0 : 1);
    actions[0]?.props.onPress?.();
  }
  expect(open).toHaveBeenCalledExactlyOnceWith(plugin, 'settings');
  expect((catalogState(plugin) as Node).props.children).toBe('On');
  const tabs: Node[] = [];
  walk(detail(plugin, 'panel rows', 'settings'), (element) => {
    if (element.type === 'Tabs' || element.type === 'TabsTrigger') tabs.push(element);
  });
  expect(tabs[0]?.props.defaultValue).toBe('settings');
  expect(tabs.slice(1).map((tab) => tab.props.value)).toEqual(['information', 'settings', 'presets']);
});
