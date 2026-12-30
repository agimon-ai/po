import { type TimelineEntry as DashboardEntry } from '@agimon-ai/po-web-dashboard/core';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useEffect: vi.fn(),
  useRef: (current: unknown) => ({ current }),
  useReducer: () => [0, vi.fn()],
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
  useCallback: (fn: unknown) => fn,
  useMemo: <T>(fn: () => T) => fn(),
  useState: (initial: unknown) => [initial, vi.fn()],
}));
vi.mock('@agimon-ai/po-core/native', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-core/native')>()),
  currentLocale: () => 'en-US',
  useT: () => (_key: string, fallback: string, values?: Record<string, string | number>) =>
    fallback.replace(/\{(\w+)\}/g, (_, name: string) => String(values?.[name] ?? '')),
}));
vi.mock('@agimon-ai/po-native-components', () => ({
  AlertIcon: 'AlertIcon',
  Button: 'Button',
  CheckIcon: 'CheckIcon',
  CodeBlock: 'CodeBlock',
  LinkText: 'LinkText',
  Markdown: 'Markdown',
  MessageItem: 'MessageItem',
  MessageItemBody: 'MessageItemBody',
  MessageItemGroup: 'MessageItemGroup',
  MessageItemHeader: 'MessageItemHeader',
  SlidersIcon: 'SlidersIcon',
  fontOf: (font: unknown) => font,
}));
vi.mock('@agimon-ai/po-native-components/shell', () => ({
  AttachmentCardStack: 'AttachmentCardStack',
  SwipeReply: 'SwipeReply',
}));
vi.mock('../src/components/ActivityPanel', () => ({ ActivityPanel: 'ActivityPanel' }));
vi.mock('../src/components/Composer', () => ({ Composer: 'Composer' }));
vi.mock('../src/components/DialogSheet', () => ({ DialogSheet: 'DialogSheet' }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('react-native', () => ({
  View: 'View',
  Text: 'Text',
  Pressable: 'Pressable',
  Image: 'Image',
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Platform: { OS: 'ios', select: (value: { ios?: unknown; default?: unknown }) => value.ios ?? value.default },
}));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => ({}), hairlineWidth: 0.5 },
  useUnistyles: () => ({ theme: { colors: {} } }),
}));

const { TimelineItem } = await import('../src/components/TimelineItem');
const { nativeContinuations, nativeSenderKey } = await import('../src/components/senderRuns');
const { actionsTarget, nativeEntry } = await import('../src/screens/SessionScreen');

function collect(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>>[] {
  if (!isValidElement(node)) {
    return Array.isArray(node) ? node.flatMap((child) => collect(child, predicate)) : [];
  }
  const el = node as ReactElement<Record<string, unknown>>;
  const out = predicate(el) ? [el] : [];
  return [...out, ...collect(el.props.children as ReactNode, predicate)];
}

describe('Wake initiative on native timeline', () => {
  it('adapts positive initiative entries with identity fields and omits raw action data', () => {
    const entry = {
      kind: 'initiative' as const,
      id: 'wake-1',
      slot: 'routine' as const,
      thought: 'Checking the overnight build.',
      sourceEntryId: 'entry-1',
      turnId: 'turn-1',
      timestamp: 1_700_000_000_000,
      activityGroupId: 'group-1',
      action: 'INTERNAL SECRET ACTION',
    } as DashboardEntry;

    const mapped = nativeEntry(entry);
    expect(mapped).toEqual([
      {
        id: 'wake-1',
        role: 'initiative',
        slot: 'routine',
        text: 'Checking the overnight build.',
        sourceEntryId: 'entry-1',
        turnId: 'turn-1',
        timestamp: 1_700_000_000_000,
        activityGroupId: 'group-1',
      },
    ]);
    expect(JSON.stringify(mapped)).not.toContain('INTERNAL SECRET ACTION');
    expect(actionsTarget(mapped[0])).toBeUndefined();
  });

  it('maps omitted thought to empty text so TimelineItem shows the calm fallback', () => {
    const mapped = nativeEntry({
      kind: 'initiative',
      id: 'wake-2',
      slot: 'self',
      sourceEntryId: 'entry-2',
      timestamp: 1_700_000_000_000,
    });
    expect(mapped).toHaveLength(1);
    expect(mapped[0]).toMatchObject({ id: 'wake-2', role: 'initiative', slot: 'self', text: '' });
  });

  it('groups an immediate assistant reply as a continuation of the initiative', () => {
    const at = Date.UTC(2026, 0, 1, 9, 0);
    const entries = [
      {
        id: 'cue',
        role: 'initiative' as const,
        slot: 'routine' as const,
        text: 'Checking.',
        turnId: 't1',
        timestamp: at,
      },
      { id: 'reply', role: 'assistant' as const, text: 'All 42 checks passed.', turnId: 't1', timestamp: at + 60_000 },
    ];
    expect(nativeSenderKey(entries[0]!)).toBe(nativeSenderKey(entries[1]!));
    expect(nativeContinuations(entries).has('reply')).toBe(true);
    expect(nativeContinuations(entries).has('cue')).toBe(false);
  });

  it('renders thought as plain Text (never Markdown), with fallback when empty', () => {
    const untrusted = '<script>alert(1)</script> **not bold** [link](https://example.com)';
    const view = TimelineItem({
      entry: {
        id: 'cue-1',
        role: 'initiative',
        slot: 'reminder',
        text: untrusted,
        timestamp: Date.UTC(2026, 0, 1, 9, 0),
      },
    }) as ReactElement<Record<string, unknown>>;

    expect(view.props.testID).toBe('entry-initiative');
    expect(view.props.accessibilityRole).toBe('text');
    expect(view.props.accessibilityLabel).toBe('Po checked in');
    expect(collect(view, (el) => el.type === 'Markdown')).toHaveLength(0);
    expect(collect(view, (el) => el.type === 'SwipeReply')).toHaveLength(0);
    const texts = collect(view, (el) => el.type === 'Text').map((el) => el.props.children);
    expect(texts).toContain(untrusted);

    const emptyView = TimelineItem({
      entry: { id: 'cue-2', role: 'initiative', slot: 'self', text: '   ', timestamp: Date.UTC(2026, 0, 1, 9, 0) },
    }) as ReactElement<Record<string, unknown>>;
    const emptyTexts = collect(emptyView, (el) => el.type === 'Text').map((el) => el.props.children);
    expect(emptyTexts).toContain('Checked in.');

    const continuedView = TimelineItem({
      continuation: true,
      entry: {
        id: 'cue-3',
        role: 'initiative',
        slot: 'routine',
        text: 'Still checking.',
        timestamp: Date.UTC(2026, 0, 1, 9, 1),
      },
    }) as ReactElement<Record<string, unknown>>;
    const continuedTexts = collect(continuedView, (el) => el.type === 'Text').map((el) => el.props.children);
    expect(continuedTexts).not.toContain('PO');
    expect(continuedTexts).toContain('Still checking.');
  });
});
