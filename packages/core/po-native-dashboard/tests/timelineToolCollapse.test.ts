import { beforeEach, describe, expect, it, vi } from 'vitest';

const avatarState = vi.hoisted(() => ({ failedIcon: undefined as string | undefined }));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useEffect: vi.fn(),
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
  useCallback: (fn: unknown) => fn,
  useState: () => [
    avatarState.failedIcon,
    (icon: string) => {
      avatarState.failedIcon = icon;
    },
  ],
}));
beforeEach(() => {
  avatarState.failedIcon = undefined;
});
vi.mock('@agimon-ai/po-native-components', () => ({
  MessageItem: 'MessageItem',
  MessageItemHeader: 'MessageItemHeader',
  MessageItemBody: 'MessageItemBody',
  MessageItemGroup: 'MessageItemGroup',
  CodeBlock: 'CodeBlock',
  Markdown: 'Markdown',
  LinkText: 'LinkText',
  fontOf: (font: unknown) => font,
  AlertIcon: 'AlertIcon',
  CheckIcon: 'CheckIcon',
  SlidersIcon: 'SlidersIcon',
}));
vi.mock('@agimon-ai/po-native-components/shell', () => ({ SwipeReply: 'SwipeReply' }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('react-native', () => ({ View: 'View', Text: 'Text', Pressable: 'Pressable', Image: 'Image' }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
// The chunk-key tests import SessionScreen; its heavy children stay out of this node suite.
vi.mock('../src/components/ActivityPanel', () => ({ ActivityPanel: 'ActivityPanel' }));
vi.mock('../src/components/Composer', () => ({ Composer: 'Composer' }));
vi.mock('../src/components/DialogSheet', () => ({ DialogSheet: 'DialogSheet' }));

const { TimelineItem } = await import('../src/components/TimelineItem');

/** The fallback card a tool row renders, unwrapping the row and the memoised call. */
function card(entry: { id: string; role: 'tool'; toolName: string; text: string }) {
  const call = TimelineItem({ entry }).props.children;
  return call.type.type(call.props);
}
/** The pressable message under a row's swipe-to-quote wrapper. */
const pressable = (row: ReturnType<typeof TimelineItem>) => row.props.children(undefined);

describe('native sender snapshots', () => {
  it('names a recorded sender accessibly and keeps legacy You said', () => {
    const author = { name: 'Ada Lee', initials: 'AL' };
    const row = pressable(TimelineItem({ entry: { id: 'human', role: 'user', text: '', author } }));
    expect(row.props.accessibilityLabel).toBe('Ada Lee said');
    const head = row.props.children[0];
    expect(head.props.children[0].props.name).toBe('Ada Lee');
    expect(head.props.children[1].props.children.props.children).toBe('AL');
    const legacy = pressable(TimelineItem({ entry: { id: 'legacy', role: 'user', text: 'Older message' } }));
    expect(legacy.props.accessibilityLabel).toBe('You said');
    expect(legacy.props.children[0]).toBeNull();
  });

  it('keeps a sender recorded by id alone, reading its name through the session', () => {
    const loadParticipantName = vi.fn();
    const row = pressable(
      TimelineItem({ entry: { id: 'h', role: 'user', text: 'hi', senderProfileId: 'u-1' }, loadParticipantName }),
    );
    const name = row.props.children[0].props.children[0];
    expect(name.props).toMatchObject({ profileId: 'u-1', load: loadParticipantName, fallback: 'Participant' });
  });

  it('leaves out the sender header on a continuation row', () => {
    const author = { name: 'Ada Lee', initials: 'AL' };
    const entry = { id: 'h', role: 'user' as const, text: 'more', author };
    expect(pressable(TimelineItem({ entry, continuation: true })).props.children[0]).toBeNull();
    const reply = { id: 'a', role: 'assistant' as const, text: 'ok' };
    expect(pressable(TimelineItem({ entry: reply, continuation: true })).props.children[0]).toBeNull();
  });

  it('draws message text as Markdown, keeping long press for message actions on user and assistant rows', () => {
    const onMessageActions = vi.fn();
    const entry = { id: 'human', role: 'user' as const, text: 'see https://a.com' };
    const text = pressable(TimelineItem({ entry, onMessageActions })).props.children[2].props.children[0];
    expect(text.type).toBe('Markdown');
    expect(text.props.text).toBe('see https://a.com');
    text.props.onLongPress();
    expect(onMessageActions).toHaveBeenCalledWith(entry);
    const reply = { id: 'a', role: 'assistant' as const, text: 'Done' };
    const row = pressable(TimelineItem({ entry: reply, onMessageActions }));
    row.props.onLongPress();
    expect(onMessageActions).toHaveBeenCalledWith(reply);
  });

  it('turns swipe-to-quote on only when the row can be quoted', () => {
    const onQuote = vi.fn();
    const entry = { id: 'human', role: 'user' as const, text: 'hi' };
    const row = TimelineItem({ entry, onQuote });
    expect(row.type).toBe('SwipeReply');
    expect(row.props.enabled).toBe(true);
    row.props.onReply();
    expect(onQuote).toHaveBeenCalledWith(entry);
    expect(TimelineItem({ entry: { ...entry, pending: true }, onQuote }).props.enabled).toBe(false);
    const intercom = { id: 'i', role: 'intercom' as const, text: 'hey', author: { name: 'Faris', initials: 'FA' } };
    expect(TimelineItem({ entry: intercom, onQuote }).props.enabled).toBe(false);
  });

  it('links a reachable peer by name and labels it Peer on its host', () => {
    const open = vi.fn();
    const onOpenPeer = vi.fn((id: string) => (id === 'host-b/s9' ? open : undefined));
    const entry = {
      id: 'p',
      role: 'intercom' as const,
      text: 'hey',
      author: { name: 'Ops', initials: 'OP' },
      peer: true as const,
      peerHost: 'Build box',
      peerSessionId: 'host-b/s9',
    };
    const head = pressable(TimelineItem({ entry, onOpenPeer })).props.children[0];
    expect(head.props.children[1].props.accessibilityRole).toBe('link');
    head.props.children[1].props.onPress();
    expect(open).toHaveBeenCalledOnce();
    expect(head.props.children[2].props.children).toBe('Peer on Build box');
    const away = pressable(TimelineItem({ entry: { ...entry, peerSessionId: 'gone' }, onOpenPeer })).props.children[0];
    expect(away.props.children[1].props.accessibilityRole).toBeUndefined();
  });

  it('shows an intercom sender with its role pill and recipient', () => {
    const row = pressable(
      TimelineItem({
        entry: {
          id: 'i',
          role: 'intercom',
          text: 'hey',
          author: { name: 'Faris', initials: 'FA' },
          senderRole: 'po-developer',
          recipientName: 'Ada',
        },
      }),
    );
    const head = row.props.children[0];
    expect(head.props.children[1].props.children).toBe('Faris');
    expect(head.props.children[2].props.children).toBe('po-developer');
    expect(head.props.children[3].props.children).toBe('to Ada');
  });
});

describe('native fallback tool disclosure', () => {
  it.each(['read', 'edit', 'write', 'find', 'ls', 'grep', 'bash'])('%s is header-only until opened', (toolName) => {
    const item = card({ id: 'call', role: 'tool', toolName, text: 'result output' });
    expect(item.props.expandable).toBe(true);
    const closed = item.props.children({ expanded: false });
    expect(closed.props.children[1]).toBeNull();
    const opened = item.props.children({ expanded: true });
    expect(opened.props.children[1].props.children.props.text).toBe('result output');
  });

  it('leaves other fallback tools unchanged', () => {
    const item = card({ id: 'call', role: 'tool', toolName: 'other', text: 'output' });
    expect(item.props.expandable).toBe(false);
    expect(item.props.children({ expanded: false }).props.children[1]).not.toBeNull();
  });

  it.each([
    [{ running: false, isError: false }, 'ok'],
    [{ running: true, isError: false }, 'running'],
    [{ running: false, isError: true }, 'error'],
    [undefined, 'neutral'],
  ] as const)('groups calls under one header following the final status %j', (final, tone) => {
    const call = (id: string, payload: { running: boolean; isError: boolean } | undefined) => ({
      id,
      role: 'tool' as const,
      toolName: id === 'c' ? 'bash' : 'read',
      text: '',
      payload,
    });
    const row = TimelineItem({
      entry: {
        id: 'tools:a',
        role: 'tools',
        text: '',
        calls: [
          call('a', { running: false, isError: true }),
          call('b', { running: true, isError: false }),
          call('c', final),
        ],
      },
    });
    const group = row.props.children;
    expect(group.props).toMatchObject({ tone, title: '3 tool calls', summary: 'read, bash' });
    expect(group.props.children).toHaveLength(3);
    expect(group.props.children[0].props.entry.payload.isError).toBe(true);
  });
});

it('draws the recorded avatar, falls back on failure, and tries a changed avatar', () => {
  const entry = {
    id: 'reply',
    role: 'assistant' as const,
    text: 'Done',
    author: { name: 'Bea', initials: 'BE', icon: 'data:image/png;base64,avatar' },
  };
  const face = (value = entry) =>
    pressable(TimelineItem({ entry: value })).props.children[0].props.children[0].props.children;
  expect(face().type).toBe('Image');
  expect(face().props.source).toEqual({ uri: entry.author.icon });
  face().props.onError();
  expect(face().type).toBe('Text');
  expect(face().props.children).toBe('BE');
  expect(face({ ...entry, author: { ...entry.author, icon: 'data:image/png;base64,new' } }).type).toBe('Image');
  expect(
    pressable(TimelineItem({ entry: { ...entry, author: undefined } })).props.children[0].props.children[0].props
      .children.props.children,
  ).toBe('PO');
});

describe('native settings switch history row', () => {
  it('renders the localized cue once with its time', () => {
    const row = TimelineItem({
      entry: {
        id: 'switch:s',
        role: 'switch',
        text: '',
        timestamp: Date.UTC(2026, 0, 1, 9, 30),
        payload: { switchId: 's', from: { mode: [] }, to: { mode: ['plan', 'plan:high'] } },
      },
    });
    expect(row.props.testID).toBe('entry-switch');
    const [, , cue, time] = row.props.children;
    expect(cue.props.children).toBe('Plan turned on');
    expect(time.props.timestamp).toBe(Date.UTC(2026, 0, 1, 9, 30));
  });
});

describe('two-mode stable tool chunk keys', () => {
  const tool = (seq: number, extra: Record<string, unknown> = {}) => ({
    id: 'call-' + seq,
    role: 'tool' as const,
    toolName: 'read',
    text: '',
    activityGroupId: 'run',
    seq,
    ...extra,
  });
  const keysOf = (grouped: readonly { id: string; calls?: readonly { id: string }[] }[]): Record<string, string> =>
    Object.fromEntries(grouped.flatMap((row) => (row.calls ?? []).map((call) => [call.id, row.id])));

  it('keeps ordinal chunks identical across older prepends and live appends for ordinalBase start', async () => {
    const { createToolGrouper } = await import('../src/screens/SessionScreen');
    const run = Array.from({ length: 60 }, (_, ordinal) => tool(1000 + ordinal, { ordinal, ordinalBase: 'start' }));
    const window = createToolGrouper()(run.slice(25, 45));
    const prepended = createToolGrouper()(run.slice(5, 45));
    const appended = createToolGrouper()(run.slice(5, 60));
    expect(window.map((row) => row.id)).toEqual(['tools:run:1', 'tools:run:2']);
    for (const [call, key] of Object.entries(keysOf(window))) {
      expect(keysOf(prepended)[call]).toBe(key);
      expect(keysOf(appended)[call]).toBe(key);
    }
    expect(keysOf(appended)['call-1059']).toBe('tools:run:2');
  });

  it('keeps durable seq buckets identical for a >2,000-record ordinalBase unknown run', async () => {
    const { createToolGrouper } = await import('../src/screens/SessionScreen');
    const run = Array.from({ length: 2200 }, (_, index) => tool(5000 + index, { ordinalBase: 'unknown' }));
    const grouper = createToolGrouper();
    const tail = keysOf(grouper(run.slice(2100, 2150)));
    const prepended = keysOf(grouper(run.slice(2000, 2150)));
    const appended = keysOf(grouper(run.slice(2000, 2200)));
    expect(tail['call-7100']).toBe('tools:run:seq:177');
    for (const [call, key] of Object.entries(tail)) {
      expect(prepended[call]).toBe(key);
      expect(appended[call]).toBe(key);
    }
  });
});
