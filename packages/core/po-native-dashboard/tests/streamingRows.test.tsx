import { sessionStoreFor } from '@agimon-ai/po-web-dashboard/core';
import { act, memo, type ReactElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Real React, so memo and hook identity decide what renders. Nothing here draws a host element, so React needs no DOM.
const drawn = vi.hoisted(() => [] as string[]);
vi.mock('react-native', () => ({
  AccessibilityInfo: {
    announceForAccessibility: vi.fn(),
    addEventListener: () => ({ remove: () => undefined }),
    isReduceMotionEnabled: async () => false,
  },
  Keyboard: { addListener: () => ({ remove: () => undefined }) },
  KeyboardAvoidingView: () => null,
  Platform: { OS: 'ios' },
  Text: () => null,
  View: ({ children }: { children?: ReactNode }) => children,
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', async () => {
  const none = () => null;
  // As FlashList does, a cell draws again only for a new item or a new renderItem.
  const Cell = memo(({ item, renderItem }: { item: unknown; renderItem: (item: unknown) => ReactNode }) =>
    renderItem(item),
  );
  const List = ({
    data,
    keyExtractor,
    renderItem,
  }: {
    data: readonly unknown[];
    keyExtractor: (item: unknown) => string;
    renderItem: (item: unknown) => ReactNode;
  }) => data.map((item) => <Cell key={keyExtractor(item)} item={item} renderItem={renderItem} />);
  return {
    Button: none,
    EmptyState: none,
    fontOf: () => '',
    List,
    LoadingState: none,
    LockIcon: none,
    MessageIcon: none,
    Sheet: none,
    SheetContent: none,
    SheetHeader: none,
    SheetTitle: none,
    Tabs: none,
    TabsList: none,
    TabsTrigger: none,
  };
});
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('../src/components/ActivityPanel', () => ({ ActivityPanel: () => null, CrewActivity: () => null }));
vi.mock('../src/components/Composer', () => ({ Composer: () => null }));
vi.mock('../src/components/DialogSheet', () => ({ DialogSheet: () => null }));
vi.mock('../src/components/MessageActionsSheet', () => ({ MessageActionsSheet: () => null }));
vi.mock('../src/components/QueueSheet', () => ({ SessionQueueSheet: () => null }));
vi.mock('../src/components/PeopleDock', () => ({ PeopleDock: () => null, PeopleJournal: () => null }));
vi.mock('../src/components/TimelineItem', () => ({
  TimelineItem: ({ entry }: { entry: { id: string } }) => {
    drawn.push(entry.id);
    return null;
  },
}));

import { nativeSlotProps } from '../src/components/slotProps';
import type { TimelineEntry } from '../src/components/TimelineItem';
import { createSetKeeper, SessionScreen, type SessionScreenProps } from '../src/screens/SessionScreen';

const SESSION = 'streaming-rows';
const STATUSES = {};
const store = sessionStoreFor(SESSION);
const initial = store.state;
let root: Root;

function container(): Element {
  const node = { addEventListener: () => undefined, removeEventListener: () => undefined };
  return {
    ...node,
    nodeType: 1,
    nodeName: 'DIV',
    tagName: 'DIV',
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    textContent: '',
    ownerDocument: { ...node, nodeType: 9 },
  } as unknown as Element;
}

const history = [
  { id: 'question', kind: 'user', text: 'Where are we?' },
  { id: 'answer', kind: 'assistant', text: 'Nearly there.', thinking: '' },
  { id: 'follow-up', kind: 'user', text: 'And now?' },
];
function stream(text: string) {
  store.setState((state) => ({
    ...state,
    streaming: true,
    entries: [...(state.entries.length ? state.entries.slice(0, 3) : history), tail(text)] as typeof state.entries,
  }));
}
const tail = (text: string) => ({ id: 'live', kind: 'assistant', text, thinking: '', streaming: true });

/** What the app hands the screen: new closures on every render, over the values that really changed. */
function screen(overrides: Partial<SessionScreenProps> = {}): ReactElement {
  return (
    <SessionScreen
      sessionId={SESSION}
      statuses={STATUSES}
      liveTranscript
      onSend={() => true}
      onDraftChange={() => undefined}
      onOpenImage={() => undefined}
      openAttachment={async () => undefined}
      onOpenProviders={() => undefined}
      onQuoted={() => undefined}
      composer={{ live: true }}
      {...overrides}
    />
  );
}
const render = (element: ReactElement) => act(async () => root.render(element));

const template: NonNullable<SessionScreenProps['transcript']> = {
  createGrouper: () => (entries) => [...entries],
  renderItem: (entry: TimelineEntry, builtIn) => {
    drawn.push('template:' + entry.id);
    return builtIn(entry);
  },
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', { HTMLIFrameElement: class {} });
  store.setState(() => initial);
  root = createRoot(container());
  stream('One');
  drawn.length = 0;
});
afterEach(async () => {
  await act(async () => root.unmount());
  store.setState(() => initial);
  vi.unstubAllGlobals();
});

it.each<[string, Partial<SessionScreenProps>]>([
  ['its own slot props', {}],
  ['the app slot props', { slotProps: nativeSlotProps(SESSION, STATUSES, () => undefined) }],
  ['a template', { transcript: template }],
  ['a team session', { transcript: template, collaboration: { team: true } }],
])('draws no timeline row for an unrelated root update with %s', async (_name, overrides) => {
  await render(screen(overrides));
  expect(new Set(drawn.filter((id) => !id.startsWith('template:')))).toEqual(
    new Set(['question', 'answer', 'follow-up', 'live']),
  );
  drawn.length = 0;
  for (let update = 0; update < 5; update++)
    await render(
      screen({ ...overrides, ...(overrides.collaboration ? { collaboration: { ...overrides.collaboration } } : {}) }),
    );
  expect(drawn).toEqual([]);
});

it.each<[string, Partial<SessionScreenProps>, string[]]>([
  ['the built-in rows', {}, ['live']],
  ['a template', { transcript: template }, ['template:live', 'live']],
  ['a team session', { transcript: template, collaboration: { team: true } }, ['template:live', 'live']],
])('draws only the live row for each streamed update with %s', async (_name, overrides, rows) => {
  await render(screen(overrides));
  for (const text of ['One two', 'One two three', 'One two three four']) {
    drawn.length = 0;
    await act(async () => stream(text));
    expect(drawn).toEqual(rows);
  }
});

it('still redraws the rows when the slot props they read change', async () => {
  await render(screen({ slotProps: nativeSlotProps(SESSION, STATUSES, () => undefined) }));
  drawn.length = 0;
  await render(
    screen({ slotProps: nativeSlotProps(SESSION, STATUSES, () => undefined, undefined, { canInteract: true }) }),
  );
  expect(new Set(drawn)).toEqual(new Set(['question', 'answer', 'follow-up', 'live']));
});

it('keeps a set until its members change', () => {
  const keep = createSetKeeper();
  const first = keep(new Set(['a', 'b']));
  expect(keep(new Set(['b', 'a']))).toBe(first);
  expect(keep(new Set(['a', 'c']))).toEqual(new Set(['a', 'c']));
  expect(keep(new Set())).toEqual(new Set());
});
