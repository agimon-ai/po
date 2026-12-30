import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  Modal: 'Modal',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  Text: 'Text',
  View: 'View',
}));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: {
    create: () =>
      new Proxy(
        {},
        {
          get: (_target, key) => (key === 'tile' || key === 'initials' || key === 'row' ? () => ({}) : {}),
        },
      ),
  },
}));
vi.mock('@agimon-ai/po-core/native', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agimon-ai/po-core/native')>();
  return { ...actual, useT: () => actual.t };
});
vi.mock('@agimon-ai/po-native-components', () => ({
  agentInitials: (label: string) => label.slice(0, 2).toUpperCase(),
  CheckIcon: 'CheckIcon',
  ChevronDownIcon: 'ChevronDownIcon',
  Dot: 'Dot',
  fontOf: () => ({}),
  GearIcon: 'GearIcon',
  MenuIcon: 'MenuIcon',
  PlusIcon: 'PlusIcon',
  SectionLabel: 'SectionLabel',
  UsersIcon: 'UsersIcon',
}));

import { HostDrawer } from '../src/screens/HostDrawer';

describe('HostDrawer', () => {
  it('shows Connecting for a host in recovery, Connected when online, and Offline otherwise', () => {
    const tree = HostDrawer({
      open: true,
      hosts: [
        { id: 'h1', label: 'MacBook', address: 'mac.local', online: true, waiting: 0 },
        { id: 'h2', label: 'Staging', address: 'staging.local', online: false, connecting: true, waiting: 0 },
        { id: 'h4', label: 'Old', address: 'old.local', online: false, statusLabel: 'Needs update', waiting: 0 },
        { id: 'h3', label: 'Desktop', address: 'desk.local', online: false, waiting: 0 },
      ],
      scope: undefined,
      onScope: vi.fn(),
      onClose: vi.fn(),
      onAdd: vi.fn(),
      onManage: vi.fn(),
    });
    const serialized = JSON.stringify(tree);
    expect(serialized).toContain('mac.local · Connected');
    expect(serialized).toContain('staging.local · Connecting');
    expect(serialized).toContain('desk.local · Offline');
    expect(serialized).toContain('Needs update · old.local');
  });
});
