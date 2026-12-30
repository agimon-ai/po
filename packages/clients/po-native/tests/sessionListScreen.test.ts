import type { ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@agimon-ai/po-native-components', () => ({
  Button: 'button',
  AgentAvatar: 'agent-avatar',
  EmptyState: 'empty',
  List: 'list',
  ListRow: 'row',
  fontOf: (value: string) => value,
  HostTag: 'host-tag',
  InfoStrip: 'info-strip',
  LiveDuration: 'clock',
  MessageIcon: 'message-icon',
}));
vi.mock('react-native', () => ({ ScrollView: 'scroll', Text: 'text', View: 'view' }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));

import { SessionListScreen } from '../src/screens/SessionListScreen';

function elements(node: unknown): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as ReactElement<Record<string, unknown>>;
  return [element, ...elements(element.props.children)];
}

describe('merged session rail', () => {
  it('keeps identical local session IDs distinct and opens their qualified owner', () => {
    const onOpen = vi.fn();
    const onHosts = vi.fn();
    const onAdd = vi.fn();
    const tree = SessionListScreen({
      sessions: [
        { id: 'phone-a/review', title: 'Review', hostLabel: 'Studio Mac', status: 'running · 3m', active: true },
        {
          id: 'phone-b/review',
          title: 'Review',
          hostLabel: 'Travel Mac',
          status: 'Waiting for you',
          awaitingInput: true,
        },
      ],
      onOpen,
      embedded: true,
      hosts: { count: 2, onOpen: onHosts, onAdd },
    });
    const nodes = elements(tree);
    const rows = nodes.filter((node) => node.type === ('row' as unknown));
    expect(rows.map((row) => row.key)).toEqual(['phone-a/review', 'phone-b/review']);
    expect(rows.map((row) => row.props.accessibilityLabel)).toEqual([
      'Open Review on Studio Mac',
      'Open Review on Travel Mac',
    ]);
    (rows[1]!.props.onPress as () => void)();
    expect(onOpen).toHaveBeenCalledExactlyOnceWith('phone-b/review');
    expect(nodes.filter((node) => node.type === ('button' as unknown))).toHaveLength(0);
    expect(onHosts).not.toHaveBeenCalled();
    expect(onAdd).not.toHaveBeenCalled();
  });

  it('retains the original single-host list and empty state contract', () => {
    const onOpen = vi.fn();
    const nodes = elements(SessionListScreen({ sessions: [{ id: 'a/review', title: 'Review' }], onOpen }));
    const list = nodes.find((node) => node.type === ('list' as unknown))!;
    expect((list.props.empty as ReactElement<{ title: string; description: string }>).props).toMatchObject({
      title: 'No sessions yet',
      description: 'Sessions you start on this phone or on your computer show here.',
    });
    const row = (list.props.renderItem as (item: { id: string; title: string }) => ReactElement<{ onPress(): void }>)({
      id: 'a/review',
      title: 'Review',
    });
    row.props.onPress();
    expect(onOpen).toHaveBeenCalledExactlyOnceWith('a/review');
  });
});

it('says who an assistant is: its position, or what kind of assistant it is', () => {
  const nodes = elements(
    SessionListScreen({
      embedded: true,
      onOpen: vi.fn(),
      sessions: [
        { id: 'mira', title: 'Mira', role: 'Director of Sales', assistant: true },
        { id: 'po', title: 'Po', coordinator: true, dormant: true },
        { id: 'release', title: 'Release' },
      ],
    }),
  );
  const rows = nodes.filter((node) => node.type === ('row' as unknown));
  expect(rows.map((row) => row.props.accessibilityLabel)).toEqual([
    'Open Mira, Director of Sales',
    'Open Po, coordinator assistant, stopped, open to wake',
    'Open Release',
  ]);
  expect(rows.map((row) => (row.props.trailing as ReactElement<{ role: string }> | undefined)?.props.role)).toEqual([
    'Director of Sales',
    'Coordinator',
    undefined,
  ]);
});

it('keeps stale rows read-only without live clocks and separates update required', () => {
  const onOpen = vi.fn();
  const nodes = elements(
    SessionListScreen({
      embedded: true,
      onOpen,
      sessions: [{ id: 'b/same', title: 'Review', stale: true, clock: { label: 'running', since: 100 } }],
      connections: [{ id: 'b', label: 'b.local', status: 'update_required', onRetry: vi.fn() }],
    }),
  );
  const row = nodes.find((node) => node.type === ('row' as unknown))!;
  expect(row.props.disabled).toBe(true);
  (row.props.onPress as () => void)();
  expect(onOpen).not.toHaveBeenCalled();
  expect(nodes.some((node) => node.type === ('clock' as unknown))).toBe(false);
  expect(nodes.find((node) => node.type === ('info-strip' as unknown))!.props.message).toContain('needs an app update');
});

it('shows Retry only when stalled, keeps stale-only non-inert rows pressable, and hides empty copy while connecting', () => {
  const onOpen = vi.fn();
  const onRetry = vi.fn();
  const nodes = elements(
    SessionListScreen({
      embedded: true,
      onOpen,
      sessions: [
        { id: 'a/ready', title: 'Ready stale', stale: true, inert: false },
        { id: 'b/inert', title: 'Inert stale', stale: true, inert: true },
      ],
      connections: [
        { id: 'a', label: 'studio.local', status: 'connecting', ready: true, onRetry },
        { id: 'b', label: 'staging.local', status: 'connecting', ready: true, stalled: true, onRetry },
      ],
    }),
  );
  const strips = nodes.filter((node) => node.type === ('info-strip' as unknown));
  expect(strips).toHaveLength(2);
  expect(strips[0]!.props.message).toContain('Loading live updates from studio.local');
  expect(strips[0]!.props.onAction).toBeUndefined();
  expect(strips[1]!.props.message).toContain("Couldn't load live updates from staging.local.");
  expect(strips[1]!.props.onAction).toBe(onRetry);

  const rows = nodes.filter((node) => node.type === ('row' as unknown));
  expect(rows[0]!.props.disabled).toBe(false);
  (rows[0]!.props.onPress as () => void)();
  expect(onOpen).toHaveBeenCalledExactlyOnceWith('a/ready');
  expect(rows[1]!.props.disabled).toBe(true);
  (rows[1]!.props.onPress as () => void)();
  expect(onOpen).toHaveBeenCalledTimes(1);

  // Non-embedded list suppresses EmptyState while any host is still connecting.
  const emptyNodes = elements(
    SessionListScreen({
      sessions: [],
      onOpen,
      connections: [{ id: 'a', label: 'studio.local', status: 'connecting', ready: true, onRetry }],
    }),
  );
  const list = emptyNodes.find((node) => node.type === ('list' as unknown))!;
  expect(list.props.empty).toBeUndefined();
});
