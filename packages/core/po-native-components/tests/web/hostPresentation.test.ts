import type { ReactElement } from 'react';
import { expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ ScrollView: 'scroll', View: 'view', Text: 'text' }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('../../src/components/SegmentedControl', () => ({ SegmentedControl: 'segmented' }));
vi.mock('../../src/components/Button', () => ({ Button: 'button' }));
vi.mock('../../src/components/Badge', () => ({ Badge: 'badge' }));
vi.mock('../../src/components/Panel', () => ({ Panel: 'panel' }));
vi.mock('../../src/icons/icons', () => ({ AlertIcon: 'icon' }));
vi.mock('../../src/components/AgentAvatar', () => ({ agentInitials: () => 'SL' }));
vi.mock('../../src/lib/haptics', () => ({ selectionTick: vi.fn() }));

import { HostFilter } from '../../src/components/HostFilter';
import { HostTag } from '../../src/components/HostTag';
import { InfoStrip } from '../../src/components/InfoStrip';

function nodes(node: unknown): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as ReactElement<Record<string, unknown>>;
  return [element, ...nodes(element.props.children)];
}
it('uses segmented control for short names, resets forgotten selection and emits display choices', () => {
  const onChange = vi.fn();
  const control = HostFilter({ hosts: [{ id: 'a', label: 'a.local' }], value: 'forgotten', onChange });
  expect(control.type).toBe('segmented');
  expect(control.props.value).toBe('');
  control.props.onValueChange('a');
  control.props.onValueChange('');
  expect(onChange.mock.calls).toEqual([['a'], [null]]);
});
it('scrolls many or long computer names with 44 point choices', () => {
  const onChange = vi.fn();
  const tree = HostFilter({ hosts: [{ id: 'a', label: 'a-very-long-address.example.com' }], value: null, onChange });
  expect(tree.type).toBe('scroll');
  expect(tree.props.horizontal).toBe(true);
  const button = nodes(tree).filter(({ type }) => type === ('button' as unknown))[1]!;
  (button.props.onPress as () => void)();
  expect(onChange).toHaveBeenCalledWith('a');
  expect(HostFilter({ hosts: ['a', 'b', 'c'].map((id) => ({ id, label: id })), value: null, onChange }).type).toBe(
    'scroll',
  );
});
it('builds a neutral badge with initials and an accessible full computer label', () => {
  const tag = HostTag({ label: 'studio.local' });
  expect(tag.type).toBe('badge');
  expect(tag.props.accessibilityLabel).toBe('Computer: studio.local');
  expect(nodes(tag).map((node) => node.props.children)).toContain('studio.local');
  expect(nodes(tag).map((node) => node.props.children)).toContain('SL');
});
it('composes a quiet panel, icon, explanation and retry text action without a spinner', () => {
  const onAction = vi.fn();
  const strip = InfoStrip({ message: 'Offline. Showing last known sessions.', actionLabel: 'Retry', onAction });
  expect(strip.type).toBe('panel');
  const button = nodes(strip).find(({ type }) => type === ('button' as unknown))!;
  expect(button.props.variant).toBe('ghost');
  (button.props.onPress as () => void)();
  expect(onAction).toHaveBeenCalledOnce();
});
