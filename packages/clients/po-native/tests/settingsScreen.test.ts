import type { ReactElement } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('@agimon-ai/po-core/native', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-core/native')>();
  return { ...actual, useT: () => actual.t };
});
vi.mock('react-native', () => ({
  KeyboardAvoidingView: 'keyboard-avoiding-view',
  Platform: { OS: 'ios' },
  Pressable: 'pressable',
  ScrollView: 'scroll',
  Text: 'text',
  View: 'view',
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () => {
  const icon = 'icon';
  return {
    ActivityIcon: icon,
    Button: 'button',
    ChevronRightIcon: icon,
    DownloadIcon: icon,
    Dot: 'dot',
    FolderIcon: icon,
    GearIcon: icon,
    InfoStrip: 'info-strip',
    Input: 'input',
    LanguagesIcon: icon,
    LockIcon: icon,
    MessageIcon: icon,
    MonitorIcon: icon,
    PaletteIcon: icon,
    Panel: 'panel',
    SectionLabel: 'section-label',
    Select: 'select',
    SparklesIcon: icon,
    TaskIcon: icon,
    Textarea: 'textarea',
    UserIcon: icon,
    UsersIcon: icon,
    WrenchIcon: icon,
    fontOf: (value: string) => value,
  };
});
vi.mock('../src/components/TabBar', () => ({ TAB_BAR_CLEARANCE: 96 }));

import { SettingsScreen } from '../src/screens/SettingsScreen';

function elements(node: unknown): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as ReactElement<Record<string, unknown>>;
  const rendered = typeof element.type === 'function' ? (element.type as (p: unknown) => unknown)(element.props) : null;
  return [element, ...elements(rendered), ...elements(element.props.children)];
}

it('opens Computer detail from the single-computer row and shows item.status in the chooser', () => {
  const onOpen = vi.fn();
  const onOpenComputer = vi.fn();
  const single = elements(
    SettingsScreen({
      hostAddress: 'Studio Mac',
      onOpen,
      onOpenComputer,
    }),
  );
  const studioRow = single.find(
    (node) =>
      node.type === ('pressable' as unknown) &&
      elements(node.props.children).some((child) => child.props.children === 'Studio Mac'),
  )!;
  (studioRow.props.onPress as () => void)();
  expect(onOpenComputer).toHaveBeenCalledOnce();

  // Multi-computer chooser displays item.status for each computer.
  const chooser = elements(
    SettingsScreen({
      hostAddress: 'Studio Mac',
      onOpen,
      phoneOnly: true,
      onChooseComputer: vi.fn(),
      computers: [
        { id: 'a', label: 'MacBook Pro', online: true, status: 'Online' },
        { id: 'b', label: 'Studio Mac', online: false, status: 'Connecting' },
        { id: 'c', label: 'Mac mini', online: true, status: 'Needs update' },
        { id: 'd', label: 'Home Mac', online: false, status: 'Offline' },
      ],
    }),
  );
  const texts = chooser.filter((node) => node.type === ('text' as unknown)).map((node) => node.props.children);
  expect(texts).toContain('Online');
  expect(texts).toContain('Connecting');
  expect(texts).toContain('Needs update');
  expect(texts).toContain('Offline');
});

it('finds Vault by the translated environment label and opens the selected computer panel', () => {
  const onOpenPanel = vi.fn();
  const directory = (hostSearch: string) =>
    elements(
      SettingsScreen({
        hostAddress: 'Studio Mac',
        onOpen: vi.fn(),
        onHostSearch: vi.fn(),
        hostSearch,
        onOpenPanel,
        panels: [{ id: 'vault', label: 'Vault & environments', detail: 'Sign-ins' }],
      }),
    );
  const rows = directory(' ENVIRON ');
  const text = rows.map((item) => item.props.children);
  expect(text).toContain('Sign-ins, secrets and settings on Studio Mac');
  expect(text).not.toContain('Providers');
  const row = rows.find((item) => item.props.accessibilityLabel === 'Open Vault & environments')!;
  (row.props.onPress as () => void)();
  expect(onOpenPanel).toHaveBeenCalledWith('vault');
  expect(directory('nonexistent').map((item) => item.props.children)).toContain('No matches. Try a different search.');
});
