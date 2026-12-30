import { defineNativePlugin, type ToolPromptRenderProps } from '@agimon-ai/po-core/native';
import {
  activateWebPluginSession,
  bindHistoryReader,
  clearPagedOlderHistory,
  HOST_SLOTS,
  installSessionWebPlugins,
  resetWebPlugins,
  sessionStoreFor,
  setHasNewerHistory,
  setPagedOlderHistory,
  setSessionCompacting,
  streamedSessions,
  type TimelineEntry as DashboardEntry,
  ToolRendererBoundary,
  type ToolPromptInput,
  webPluginRegistryRevision,
} from '@agimon-ai/po-web-dashboard/core';
import * as dashboard from '@agimon-ai/po-web-dashboard/core';
import { Children, isValidElement, type ReactElement, type ReactNode, useEffect } from 'react';
import { AccessibilityInfo } from 'react-native';
import { afterEach, describe, expect, it, vi } from 'vitest';

const drafts = vi.hoisted(() => ({ current: {} as Record<string, string> }));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useEffect: vi.fn(),
  useLayoutEffect: (effect: () => void) => effect(),
  useRef: (current: unknown) => ({ current }),
  useReducer: () => [0, vi.fn()],
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
  useCallback: (fn: unknown) => fn,
  useMemo: <T>(fn: () => T) => fn(),
  useState: (initial: unknown) =>
    typeof initial === 'object'
      ? [
          drafts.current,
          (update: (current: Record<string, string>) => Record<string, string>) => {
            drafts.current = update(drafts.current);
          },
        ]
      : [initial, vi.fn()],
}));
// Screens are called as plain functions here, so a store read is its selector over the current state.
vi.mock('@tanstack/react-store', async (original) => ({
  ...(await original<typeof import('@tanstack/react-store')>()),
  useStore: <S, T>(store: { state: S }, select: (state: S) => T) => select(store.state),
}));
vi.mock('react-native', () => ({
  KeyboardAvoidingView: 'KeyboardAvoidingView',
  Platform: { OS: 'ios' },
  AccessibilityInfo: { announceForAccessibility: vi.fn() },
  Text: 'Text',
  View: 'View',
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () => ({
  Button: 'Button',
  EmptyState: 'EmptyState',
  LockIcon: 'LockIcon',
  LoadingState: 'LoadingState',
  fontOf: () => '',
  List: 'List',
  MessageIcon: 'MessageIcon',
  Sheet: 'Sheet',
  SheetContent: 'SheetContent',
  SheetHeader: 'SheetHeader',
  SheetTitle: 'SheetTitle',
  Tabs: 'Tabs',
  TabsList: 'TabsList',
  TabsTrigger: 'TabsTrigger',
}));
vi.mock('../src/components/ActivityPanel', () => ({ ActivityPanel: 'ActivityPanel' }));
vi.mock('../src/components/Composer', () => ({ Composer: 'Composer' }));
vi.mock('../src/components/DialogSheet', () => ({ DialogSheet: 'DialogSheet' }));
vi.mock('../src/components/TimelineItem', () => ({ TimelineItem: 'TimelineItem' }));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));

import type { ToolMessageRenderProps, SessionLiveStatus } from '@agimon-ai/po-core/native';
import { setStringAsync } from 'expo-clipboard';

import { childDraftStore } from '../src/components/childDraftStore';
import { ChildGuidanceComposer } from '../src/components/ChildGuidanceComposer';
import { MessageActionsSheet, type MessageActionsSheetProps } from '../src/components/MessageActionsSheet';
import { PeopleDock } from '../src/components/PeopleDock';
import { nativeSlotProps } from '../src/components/slotProps';
import { SwitchNotice } from '../src/components/SwitchNotice';
import type { TimelineEntry } from '../src/components/TimelineItem';
import { ChildConversationScreen, type ChildConversationScreenProps } from '../src/screens/ChildConversationScreen';
import {
  createNativeEntryMapper,
  createNativeTranscriptMapper,
  createRetentionToolSelector,
  createToolGrouper,
  findTranscriptRowIndex,
  nativeCatchUp,
  nativeEntry,
  NativeTranscript,
  type NativeTranscriptContext,
  SessionScreen,
  type SessionScreenProps,
  settleLatestJump,
  startLatestJump,
  PromptFrame,
} from '../src/screens/SessionScreen';

it('projects recorded human sender names and initials without inventing legacy authors', () => {
  const images = [{ mimeType: 'image/png', data: 'cGl4ZWw=' }];
  const [row] = nativeEntry({
    kind: 'user',
    id: 'human',
    text: '',
    images,
    sender: { kind: 'human', id: 'u-owner', name: 'Ada Lee' },
  });
  expect(row).toMatchObject({ role: 'user', text: '', images, author: { name: 'Ada Lee', initials: 'AL' } });
  expect(nativeEntry({ kind: 'user', id: 'legacy', text: 'Older message' })[0]?.author).toBeUndefined();
  // A hosted sender journalled by id alone has no blank author, but keeps its id for the name and picture reads.
  const [hosted] = nativeEntry({
    kind: 'user',
    id: 'hosted',
    text: 'hi',
    sender: { kind: 'human', id: 'u-member', name: '' },
  });
  expect(hosted?.author).toBeUndefined();
  expect(hosted?.senderProfileId).toBe('u-member');
});

const dialog = {
  id: 'request',
  method: 'select' as const,
  title: 'Which one?',
  message: '',
  options: ['One', 'Two'],
  placeholder: '',
  prefill: '',
};
const promptInput: ToolPromptInput = {
  dialog,
  entries: [],
  activeTools: [
    {
      kind: 'tool',
      id: 'tool',
      toolCallId: 'call',
      name: 'ask_user_question',
      args: { questions: [{ question: dialog.title }] },
      argSummary: '',
      result: null,
      output: '',
      isError: false,
      running: true,
    },
  ],
  statuses: {},
};
function PromptA() {
  return null;
}
function PromptB() {
  return null;
}

function install(sessionId: string, component = PromptA) {
  installSessionWebPlugins(sessionId, [
    defineNativePlugin({
      id: 'ask-user',
      toolRenderers: [{ tools: ['ask_user_question'], message: component, prompt: { component } }],
    }),
  ]);
}
function props(): SessionScreenProps {
  return {
    sessionId: 'session-a',
    entries: [],
    onSend: vi.fn(),
    ask: { id: dialog.id, method: dialog.method, title: dialog.title, options: [{ id: 'One', label: 'One' }] },
    onAnswer: vi.fn(),
    onCancel: vi.fn(),
    promptInput,
    statuses: { mode: 'owner-a' },
  };
}
function children(input: SessionScreenProps): ReactElement[] {
  return Children.toArray(SessionScreen(input).props.children).filter(isValidElement) as ReactElement[];
}
const inner = (element: ReactElement): ReactElement[] =>
  Children.toArray((element.props as { children?: ReactNode }).children).filter(isValidElement) as ReactElement[];
/** The prompt sits in its dock's shared frame: two levels below the screen's own children. */
function docked(input: SessionScreenProps): ReactElement[] {
  return children(input).flatMap((child) => [child, ...inner(child).flatMap((dock) => [dock, ...inner(dock)])]);
}
function boundary(input: SessionScreenProps) {
  const element = docked(input).find((child) => child.type === ToolRendererBoundary);
  if (!element) throw new Error('No prompt boundary');
  return element as ReactElement<{ children: (failed: boolean) => ReactNode }>;
}

afterEach(() => {
  resetWebPlugins();
  drafts.current = {};
});

// Hook scheduling and native rendering are not exercised. Registry resolution and host callbacks are real.
describe('native prompt host', () => {
  it('replaces the ordinary composer only while a tool claims the request', () => {
    const input = props();
    expect(children(input).some((child) => child.type === 'Composer')).toBe(true);
    install(input.sessionId);
    expect(children(input).some((child) => child.type === 'Composer')).toBe(false);
    expect(children({ ...input, promptInput: undefined }).some((child) => child.type === 'Composer')).toBe(true);
  });

  it('binds the originating session, request and statuses even when another session is active', () => {
    const input = props();
    install(input.sessionId);
    install('session-b', PromptB);
    activateWebPluginSession('session-b');
    const owner = boundary(input);
    const prompt = owner.props.children(false) as ReactElement<ToolPromptRenderProps>;
    expect(prompt.type).toBe(PromptA);
    expect(prompt.props.sessionId).toBe(input.sessionId);
    expect(prompt.props.statuses).toEqual(input.statuses);
    prompt.props.answer('answer envelope');
    prompt.props.cancel();
    expect(input.onAnswer).toHaveBeenCalledWith(dialog.id, 'answer envelope');
    expect(input.onCancel).toHaveBeenCalledWith(dialog.id);
    expect(boundary({ ...input, sessionId: 'session-b' }).key).not.toBe(owner.key);
  });

  it('retains drafts across prompt replacement and routes late appends only to their owner', () => {
    const input = props();
    const composer = children(input).find((child) => child.type === 'Composer') as ReactElement<{
      value: string;
      onChangeText: (text: string) => void;
    }>;
    composer.props.onChangeText('Before');
    install(input.sessionId);
    const prompt = boundary(input).props.children(false) as ReactElement<ToolPromptRenderProps>;
    const other = { ...input, sessionId: 'session-b', promptInput: undefined };
    const otherComposer = children(other).find((child) => child.type === 'Composer') as typeof composer;
    expect(otherComposer.props.value).toBe('');
    otherComposer.props.onChangeText('Other');
    prompt.props.appendComposerDraft('  saved prompt  ');
    prompt.props.appendComposerDraft(' ');
    expect(drafts.current).toEqual({ 'session-a': 'Before saved prompt', 'session-b': 'Other' });
    const restored = children({ ...input, promptInput: undefined }).find(
      (child) => child.type === 'Composer',
    ) as typeof composer;
    expect(restored.props.value).toBe('Before saved prompt');
    restored.props.onChangeText('');
    expect(drafts.current).toEqual({ 'session-a': '', 'session-b': 'Other' });
  });
  it('keeps the ordinary answer/cancel surface reachable on the renderer failure branch', () => {
    const input = props();
    install(input.sessionId);
    const fallback = boundary(input).props.children(true) as ReactElement<{
      ask: typeof input.ask;
      onAnswer: SessionScreenProps['onAnswer'];
      onCancel: SessionScreenProps['onCancel'];
    }>;
    expect(fallback.type).toBe('DialogSheet');
    expect(fallback.props.ask).toBe(input.ask);
    expect(fallback.props.onAnswer).toBe(input.onAnswer);
    expect(fallback.props.onCancel).toBe(input.onCancel);
  });

  it('offers Restore above the composer while offline, and still while a tool owns the prompt', () => {
    const onRestore = vi.fn();
    const input = { ...props(), offline: { onRestore } };
    const offlineLine = (value: SessionScreenProps) =>
      children(value).find((child) => (child.props as { accessibilityLiveRegion?: string }).accessibilityLiveRegion);
    const line = offlineLine({ ...input, promptInput: undefined }) as ReactElement<{ children: ReactElement[] }>;
    const restore = Children.toArray(line.props.children).filter(isValidElement)[1] as ReactElement<{
      onPress: () => void;
    }>;
    restore.props.onPress();
    expect(onRestore).toHaveBeenCalledOnce();
    install(input.sessionId);
    // An answer cannot be sent offline, so the way back stays in reach.
    expect(offlineLine(input)).toBeDefined();
  });

  it('says an unsent answer failed, beside the prompt that still holds it', () => {
    const input = props();
    install(input.sessionId);
    const alert = (value: SessionScreenProps) =>
      docked(value).find((child) => (child.props as { accessibilityRole?: string }).accessibilityRole === 'alert');
    expect(alert(input)).toBeUndefined();
    const failed = alert({ ...input, promptError: 'Not sent. Reconnect and try again.' });
    expect(failed?.props).toMatchObject({ children: 'Not sent. Reconnect and try again.' });
    expect(boundary(input)).toBeDefined();
  });

  it('announces a question to screen readers once per request, and nothing while none is asked', () => {
    const announced = (input: SessionScreenProps) => {
      vi.mocked(useEffect).mockClear();
      vi.mocked(AccessibilityInfo.announceForAccessibility).mockClear();
      SessionScreen(input);
      // Run every effect the screen registered; the registry subscription is released straight away.
      for (const [effect] of vi.mocked(useEffect).mock.calls) (effect() as (() => void) | undefined)?.();
      return vi.mocked(AccessibilityInfo.announceForAccessibility).mock.calls;
    };
    const input = props();
    install(input.sessionId);
    expect(announced(input)).toEqual([['Po is asking: Which one?']]);
    expect(announced({ ...input, ask: undefined, promptInput: undefined })).toEqual([]);
  });
});

it("lets a person's package fill an empty conversation, and keeps the list otherwise", () => {
  const input: SessionScreenProps = { ...props(), ask: undefined, promptInput: undefined };
  const region = (screen = input) =>
    children(screen).find((child) => {
      const inner = (child.props as { children?: unknown }).children;
      return isValidElement(inner) && inner.type === ToolRendererBoundary;
    });
  expect(region()).toBeUndefined();
  installSessionWebPlugins(input.sessionId, [
    defineNativePlugin({
      id: 'mine',
      fills: [{ slot: HOST_SLOTS.emptyStateRegion, id: 'welcome', component: PromptA }],
    }),
  ]);
  expect(region()?.props).toMatchObject({ children: { key: `mine:welcome:${webPluginRegistryRevision()}` } });
  expect(region({ ...input, entries: [{ kind: 'user', id: 'u', text: 'hi' }] as never })).toBeUndefined();
});

it('shows the switch notice in the conversation, but not a retry action for read-only viewers', () => {
  const input = { ...props(), sessionId: 'switch-live', liveTranscript: true };
  const change = {
    id: 's',
    phase: 'failed' as const,
    from: { mode: ['Chat'] },
    to: { mode: ['Plan'] },
    retryable: true,
  };
  sessionStoreFor(input.sessionId).setState((state) => ({ ...state, settingsSwitch: change }));
  const notice = (readOnly: boolean) =>
    children({ ...input, readOnly }).find((child) => (child.props as { change?: unknown }).change === change);
  expect(notice(false)?.props).toMatchObject({
    change,
    onRetry: expect.any(Function),
    onDismiss: expect.any(Function),
  });
  expect(notice(true)?.props).toMatchObject({ change, onRetry: undefined, onDismiss: undefined });
});

it('maps a completed switch history row in place and keeps the live notice only for actionable switches at the tail', () => {
  const input = { ...props(), sessionId: 'switch-position', liveTranscript: true };
  const store = sessionStoreFor(input.sessionId);
  const assistant = (id: string) => ({ kind: 'assistant' as const, id, text: id, thinking: '', streaming: false });
  const change = { id: 's', phase: 'complete' as const, retryable: false, from: { mode: [] }, to: { mode: ['help'] } };
  store.setState((state) => ({
    ...state,
    entries: [
      assistant('before'),
      { kind: 'switch' as const, id: 'switch:s', switchId: 's', from: change.from, to: change.to, timestamp: 1000 },
      assistant('after'),
    ],
    settingsSwitch: change,
  }));
  const list = () => {
    const rendered = renderTimeline(input);
    return Children.toArray((rendered.props as { children?: ReactNode }).children).find(
      (child): child is ReactElement<{ data: TimelineEntry[]; renderItem: (item: TimelineEntry) => ReactElement }> =>
        isValidElement(child) && child.type === 'List',
    )!.props;
  };
  const { data } = list();
  expect(data.map((entry) => entry.id)).toEqual(['before', 'switch:s', 'after']);
  expect(data[1]).toMatchObject({
    role: 'switch',
    timestamp: 1000,
    payload: { switchId: 's', to: { mode: ['help'] } },
  });
  // A completed live projection whose row is off the page adds nothing.
  store.setState((state) => ({ ...state, entries: [assistant('before'), assistant('after')] }));
  expect(list().data.map((entry) => entry.id)).toEqual(['before', 'after']);
  // A pending switch sits at the end, never at the top.
  const pending = { ...change, id: 'p', phase: 'applying' as const };
  store.setState((state) => ({ ...state, settingsSwitch: pending }));
  const live = list();
  expect(live.data.map((entry) => entry.id)).toEqual(['before', 'after', 'switch:p']);
  expect(live.renderItem(live.data[2]!).props).toMatchObject({ change: pending });
  const failed = { ...change, id: 'f', phase: 'failed' as const };
  store.setState((state) => ({ ...state, settingsSwitch: failed }));
  expect(list().data.map((entry) => entry.id)).toEqual(['before', 'after', 'switch:f']);
  store.setState((state) => ({ ...state, settingsSwitch: { ...failed, resolution: 'dismissed' as const } }));
  expect(list().data.map((entry) => entry.id)).toEqual(['before', 'after']);
  store.setState((state) => ({ ...state, settingsSwitch: pending, hasNewerHistory: true }));
  expect(list().data.map((entry) => entry.id)).toEqual(['before', 'after']);
});

it('shows a calm empty card for a new conversation, which a fill still wraps', () => {
  const input: SessionScreenProps = { ...props(), ask: undefined, promptInput: undefined };
  const card = (screen: SessionScreenProps) => {
    const list = children(screen).find((child) => isValidElement((child.props as { children?: unknown }).children));
    const inner = (list?.props as { children?: ReactElement } | undefined)?.children;
    return inner?.type === 'EmptyState' ? (inner.props as { title: string; description: string }) : undefined;
  };
  expect(card(input)).toMatchObject({
    title: 'No messages yet',
    description: 'Send a message to start working with Po.',
  });
  expect(card({ ...input, readOnly: true })?.description).toBe('Messages show here once the session has some.');
  expect(card({ ...input, entries: [{ kind: 'user', id: 'u', text: 'hi' }] as never })).toBeUndefined();
  expect(card({ ...input, empty: 'Hi Alex' })).toBeUndefined();
  // A live screen passes no entries: the session store decides, so loaded history is never hidden behind the card,
  // and before its first history page it shows loading, not empty.
  const live = { ...input, sessionId: 'session-live', entries: undefined, liveTranscript: true };
  const loading = (screen: SessionScreenProps) => {
    const list = children(screen).find((child) => isValidElement((child.props as { children?: unknown }).children));
    return (list?.props as { children?: ReactElement } | undefined)?.children?.type === 'LoadingState';
  };
  expect(loading(live)).toBe(true);
  expect(card(live)).toBeUndefined();
  streamedSessions.setState((state) => new Set([...state, 'session-live']));
  expect(loading(live)).toBe(false);
  expect(card(live)?.title).toBe('No messages yet');
  sessionStoreFor('session-live').setState((state) => ({
    ...state,
    entries: [{ kind: 'user', id: 'u', text: 'hi' }] as never,
  }));
  expect(card(live)).toBeUndefined();
});

it('shows what the app gives as the empty conversation, even past notices, until it stops giving it', () => {
  const input: SessionScreenProps = {
    ...props(),
    ask: undefined,
    promptInput: undefined,
    entries: [{ id: 'n', role: 'notice', text: 'Help mode activated.' }],
  };
  const shows = (screen: SessionScreenProps) => JSON.stringify(children(screen)).includes('Hi Alex');
  expect(shows({ ...input, empty: 'Hi Alex' })).toBe(true);
  expect(shows(input)).toBe(false);
});

it('uses the session owner draft on conversation and retained details without local tab navigation', () => {
  const onDraftChange = vi.fn();
  const slotProps = nativeSlotProps('source', {}, vi.fn());
  const input = { ...props(), promptInput: undefined, slotProps, draft: 'Retained', onDraftChange };
  const composerOf = (value: SessionScreenProps) =>
    children(value).find((child) => child.type === 'Composer') as
      | ReactElement<{ value: string; onChangeText: (text: string) => void }>
      | undefined;
  expect(composerOf(input)?.props.value).toBe('Retained');
  const detail = { ...input, panel: 'Detail', retainComposer: true };
  expect(composerOf(detail)?.props.value).toBe('Retained');
  composerOf(detail)?.props.onChangeText('Edited in detail');
  expect(onDraftChange).toHaveBeenCalledWith('Edited in detail');
  expect(children(detail).some((child) => child.type === 'Tabs')).toBe(false);
  expect(composerOf({ ...detail, retainComposer: false })).toBeUndefined();
  expect(composerOf({ ...input, draft: 'Edited in detail' })?.props.value).toBe('Edited in detail');
});

it('keeps finished step history free of composer, approval, overlays and wake controls', () => {
  const input = props();
  install(input.sessionId);
  const history = children({
    ...input,
    panel: 'Saved step transcript',
    readOnly: true,
    retainComposer: true,
    stopped: { onWake: vi.fn(), waking: false, folder: '/history' },
  });
  expect(history.some((child) => child.type === 'Composer')).toBe(false);
  expect(history.some((child) => child.type === 'DialogSheet')).toBe(false);
  expect(history.some((child) => child.type === ToolRendererBoundary)).toBe(false);
  expect(JSON.stringify(history)).not.toContain('Wake session');
});

it('routes retained step composer controls through the supplied focused session', () => {
  const onAbort = vi.fn();
  const onSend = vi.fn();
  const input = {
    ...props(),
    sessionId: 'step-b',
    ask: undefined,
    promptInput: undefined,
    panel: 'Step transcript',
    retainComposer: true,
    draft: 'Step B draft',
    onSend,
    slotProps: nativeSlotProps('step-b', {}, vi.fn()),
    composer: { running: true, onAbort },
  };
  const composer = children(input).find((child) => child.type === 'Composer') as ReactElement<{
    value: string;
    slotProps: { sessionId: string };
    onAbort: () => void;
    onSend: (text: string) => void;
  }>;
  expect(composer.props.value).toBe('Step B draft');
  expect(composer.props.slotProps.sessionId).toBe('step-b');
  composer.props.onAbort();
  composer.props.onSend('Continue');
  expect(onAbort).toHaveBeenCalledOnce();
  expect(onSend).toHaveBeenCalledWith('Continue');
});

it('preserves inline subscriptions through text updates but invalidates changed or removed tools', () => {
  const select = createRetentionToolSelector();
  const tool: TimelineEntry = { id: 'call', role: 'tool', text: 'pending' };
  const text: TimelineEntry = { id: 'answer', role: 'assistant', text: 'one' };
  const first = select([tool, text]);
  expect(select([tool, { ...text, text: 'two' }])).toBe(first);
  const updated = { ...tool, text: 'done' };
  const next = select([updated, text]);
  expect(next).not.toBe(first);
  expect(next[0]).toBe(updated);
  expect(select([text])).toEqual([]);
  expect(first).toEqual([tool]);
});

it('reuses unchanged native rows while replacing a streamed entry', () => {
  const mapEntry = createNativeEntryMapper();
  const history = { id: 'history', kind: 'assistant' as const, text: 'Finished', thinking: '', streaming: false };
  const streaming = { id: 'streaming', kind: 'assistant' as const, text: 'Start', thinking: '', streaming: true };
  const first = [history, streaming].flatMap(mapEntry);
  const updated = Object.defineProperty({ ...streaming, text: 'Start and continue' }, 'entryRevision', { value: 2 });
  const next = [history, updated].flatMap(mapEntry);
  expect(next[1]?.entryRevision).toBe(2);
  expect(first[1]?.entryRevision).toBeUndefined();
  expect(next[0]).toBe(first[0]);
  expect(next[1]).not.toBe(first[1]);
  expect(next[1]?.text).toBe('Start and continue');
  expect(createNativeEntryMapper()(history)[0]).not.toBe(first[0]);
});

it('maps only the live assistant across text deltas and rebuilds on structural changes', () => {
  const store = sessionStoreFor('map-live');
  const history = { kind: 'assistant' as const, id: 'h', text: 'history', thinking: '', streaming: false };
  const live = { ...history, id: 'live', text: 'start', streaming: true };
  store.setState((state) => ({ ...state, entries: [history, { kind: 'user', id: 'u', text: 'question' }, live] }));
  const visit = vi.fn(createNativeEntryMapper());
  const map = createNativeTranscriptMapper(visit);
  const first = map(store.state.entries, undefined, true);
  visit.mockClear();
  dashboard.applySessionFrame('map-live', {
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', delta: 'x' },
  });
  const raw = store.state.entries;
  const next = map(raw, undefined, true);
  expect(visit).toHaveBeenCalledTimes(1);
  expect(next.context.responses?.[0]).toBe(first.context.responses?.[0]);
  expect(first.entries.at(-1)?.text).toBe('start');
  expect(next.entries.at(-1)?.text).toBe('startx');
  expect(next).toEqual(createNativeTranscriptMapper()(raw, undefined, true));
  expect(map([{ ...history, text: 'changed' }, ...raw.slice(1)], undefined, true).entries[0]?.text).toBe('changed');
  expect(map(raw, undefined, false).context.streaming).toBe(false);
});

it('resolves journal and call identities against the current grouped transcript', () => {
  const group = createToolGrouper();
  const a: TimelineEntry = { id: 'a', role: 'tool', text: '' };
  const b = { ...a, id: 'b', sourceEntryId: 'journal', payload: { toolCallId: 'call' } };
  const message: TimelineEntry = { id: 'message', role: 'assistant', text: '' };
  const rows = group([a, b, message]);
  expect(findTranscriptRowIndex(rows, { entryId: 'journal' })).toBe(0);
  expect(findTranscriptRowIndex(rows, { toolCallId: 'call' })).toBe(0);
  expect(findTranscriptRowIndex(rows, { entryId: 'message' })).toBe(1);
  expect(findTranscriptRowIndex(group([message, a, b]), { entryId: 'b' })).toBe(1);
  expect(findTranscriptRowIndex(group([message, b]), { toolCallId: 'call' })).toBe(1);
  expect(findTranscriptRowIndex(group([a]), { toolCallId: 'call' })).toBe(-1);
});

it('folds consecutive tool calls into one group and keeps unchanged groups by identity', () => {
  const groupTools = createToolGrouper();
  const tool = (id: string) => ({ id, role: 'tool' as const, text: '', toolName: 'read' });
  const say = { id: 'say', role: 'assistant' as const, text: 'Looking' };
  const [a, b, c, d] = [tool('a'), tool('b'), tool('c'), tool('d')];
  const first = groupTools([a, b, say, c]);
  expect(first.map((entry) => entry.id)).toEqual(['tools:a', 'say', 'c']);
  expect(first[0]?.calls).toEqual([a, b]);
  const next = groupTools([a, b, say, c, d]);
  expect(next[0]).toBe(first[0]);
  expect(next[2]?.calls).toEqual([c, d]);
  const streamed = groupTools([a, { ...b, text: 'done' }, say, c, d]);
  expect(streamed[0]).not.toBe(next[0]);
  expect(streamed[2]).toBe(next[2]);
});

it('splits a long tool run into bounded groups whose keys hold as the run grows', () => {
  const groupTools = createToolGrouper();
  const calls = Array.from({ length: 500 }, (_, index) => ({
    id: `c${String(index)}`,
    activityGroupId: index < 5 ? 'first-span' : 'remaining-span',
    role: 'tool' as const,
    text: '',
  }));
  const grouped = groupTools(calls);
  expect(grouped).toHaveLength(25);
  expect(grouped[0]?.calls).toEqual(calls.slice(0, 20));
  expect(new Set(grouped.map((group) => group.id)).size).toBe(grouped.length);
  expect(grouped.every((group) => group.role === 'tools' && group.calls?.length === 20)).toBe(true);
  const grown = groupTools([...calls, { id: 'c500', role: 'tool', text: '' }]);
  expect(grown).toHaveLength(26);
  expect(grown[24]).toBe(grouped[24]);
  expect(grown[25]?.id).toBe('c500');
});
function renderTimeline(input: SessionScreenProps, tree = children(input)) {
  const timeline = tree.find((child) => (child.type as { type?: { name?: string } }).type?.name === 'SessionTimeline');
  if (!timeline) throw new Error('No session timeline');
  return (timeline.type as unknown as { type: (p: unknown) => ReactElement }).type(timeline.props);
}

it('reports each SessionTimeline render and commit of a streaming reply to the UI trace', () => {
  const store = sessionStoreFor('trace-stream');
  const before = store.state;
  const input: SessionScreenProps = {
    ...props(),
    entries: undefined,
    sessionId: 'trace-stream',
    liveTranscript: true,
  };
  const records: dashboard.UiTraceRecord[] = [];
  dashboard.setUiTraceSink((window) => records.push(...window));
  try {
    for (const text of ['One', 'One two', 'One two three']) {
      store.setState((state) => ({
        ...state,
        streaming: true,
        entries: [{ id: 'live', kind: 'assistant', text, thinking: '', streaming: true }],
      }));
      renderTimeline(input);
    }
    dashboard.flushUiTrace();
    const timeline = records.find((record) => record.attributes.component_name === 'SessionTimeline');
    expect(timeline).toMatchObject({ event: 'ui.renders', attributes: { renders: 3 } });
    // Only a commit records a duration.
    expect(timeline?.attributes).toHaveProperty('avg_ms');
  } finally {
    dashboard.setUiTraceSink(undefined);
    store.setState(() => before);
  }
});

it('passes the same live response scopes to grouping and work detection, without queued prompts', () => {
  const sid = 'native-response-scopes';
  const store = sessionStoreFor(sid);
  const before = store.state;
  const tool = (id: string, metadata: { turnId?: string; sourceEntryIds?: string[] }): DashboardEntry => ({
    id,
    kind: 'tool',
    toolCallId: id,
    name: 'read',
    args: {},
    argSummary: '',
    result: null,
    output: '',
    isError: false,
    running: false,
    ...metadata,
  });
  const grouper = vi.fn((entries: readonly TimelineEntry[], _context?: NativeTranscriptContext) => [...entries]);
  const showsWork = vi.fn<NonNullable<NonNullable<SessionScreenProps['transcript']>['showsWork']>>(() => true);
  const createGrouper = vi.fn<NonNullable<SessionScreenProps['transcript']>['createGrouper']>(() => grouper);
  const input: SessionScreenProps = {
    ...props(),
    entries: undefined,
    sessionId: sid,
    liveTranscript: true,
    transcript: { createGrouper, renderItem: () => null, showsWork },
  };
  const render = () => {
    const tree = children(input);
    renderTimeline(input, tree);
    const live = tree.find((child) => (child.type as { name?: string }).name === 'LiveActivity');
    if (!live) throw new Error('No live activity');
    return (live.type as (p: unknown) => ReactElement<{ status?: string }>)(live.props);
  };
  store.setState((state) => ({
    ...state,
    streaming: true,
    entries: [
      { id: 'user', kind: 'user', text: 'Prompt' },
      tool('old-tool', { sourceEntryIds: ['result-in-journal'] }),
      { id: 'settled:old', kind: 'settled', tools: 1, entryIds: ['result-in-journal'] },
      { id: 'queued', kind: 'queued', text: 'Later' },
      tool('new-tool', { turnId: 'new' }),
    ],
    pendingSteers: [{ id: 'steer', kind: 'user', text: 'Adjust', pending: true }],
  }));
  try {
    expect(render().props.status).toBeUndefined();
    const [entries, context] = grouper.mock.lastCall!;
    expect(entries.map((entry) => entry.id)).toEqual(['user', 'old-tool', 'settled:old', 'new-tool', 'steer']);
    expect(context).toEqual({
      streaming: true,
      responses: [
        { id: 'turn:old', settled: true, entries: entries.slice(1, 3) },
        { id: 'turn:new', settled: false, entries: entries.slice(3) },
      ],
    });
    expect(context?.responses?.[1]?.entries[1]).toBe(entries[4]);
    expect(entries[4]).toMatchObject({ role: 'user', pending: true });
    expect(showsWork).toHaveBeenLastCalledWith(entries, context, createGrouper.mock.lastCall?.[0]);

    setHasNewerHistory(sid, true);
    render();
    const [paged, pagedContext] = grouper.mock.lastCall!;
    expect(paged.map((entry) => entry.id)).toEqual(['user', 'old-tool', 'settled:old', 'new-tool']);
    expect(showsWork).toHaveBeenLastCalledWith(paged, pagedContext, createGrouper.mock.lastCall?.[0]);
    expect(pagedContext?.streaming).toBe(false);
    setHasNewerHistory(sid, false);

    store.setState((state) => ({ ...state, streaming: false }));
    render();
    expect(grouper.mock.lastCall?.[1]).toMatchObject({ streaming: false });
    expect(showsWork).toHaveBeenCalledTimes(2);
  } finally {
    store.setState(() => before);
  }
});

it('isolates failed activity hints and keeps the parent summary and generic tool rows', () => {
  const entries = ['parent', 'broken'].map((toolName) => ({
    id: toolName,
    role: 'tool' as const,
    text: '',
    toolName,
    payload: { toolCallId: toolName, result: null },
  }));
  const input: SessionScreenProps = {
    ...props(),
    entries,
    sessionToolRenderer: (_, name) => {
      if (name === 'broken') throw new Error('Unavailable renderer');
      return {
        tools: ['parent'],
        message: () => null,
        activity: ({ toolActivity }) => [
          'Parent',
          ...(toolActivity?.({ toolName: 'broken', args: {}, result: null, isError: false }) ?? []),
        ],
      };
    },
  };
  const rendered = renderTimeline(input);
  const list = Children.toArray((rendered.props as { children?: ReactNode }).children).find(
    (child): child is ReactElement<{ data: TimelineEntry[] }> => isValidElement(child) && child.type === 'List',
  );
  expect(list?.props.data).toMatchObject([{ role: 'tools', calls: entries }]);
  const hints: (readonly string[])[] = [];
  renderTimeline({
    ...input,
    transcript: {
      createGrouper: (activityOf) => (rows) => {
        hints.push(...rows.map(activityOf));
        return [...rows];
      },
      renderItem: () => null,
    },
  });
  expect(hints).toEqual([['Parent'], []]);
});
it('keeps only verified pending tool messages inline and regroups them once resolved', () => {
  const source = {
    subscribe: vi.fn(() => vi.fn()),
    shouldRetainInline: vi.fn((_session: string, call: { id: string }) => call.id === 'q'),
    requestId: vi.fn(() => 'request'),
  };
  const entries = ['a', 'q', 'b'].map((id) => ({
    id,
    role: 'tool' as const,
    text: '',
    toolName: 'ask',
    payload: { toolCallId: id, result: null },
  }));
  const render = () => {
    const rendered = renderTimeline({
      ...props(),
      entries,
      sessionToolRenderer: () => ({ tools: ['ask'], message: () => null, inlineRetentionSource: source }),
    });
    const list = Children.toArray((rendered.props as { children?: ReactNode }).children).find(
      (child): child is ReactElement<{ data: TimelineEntry[] }> => isValidElement(child) && child.type === 'List',
    );
    return list?.props.data;
  };
  expect(render()).toEqual(entries);
  source.shouldRetainInline.mockImplementationOnce(() => {
    throw new Error('Unavailable state');
  });
  source.requestId.mockImplementationOnce(() => {
    throw new Error('Missing navigation');
  });
  expect(render()).toEqual(entries);
  expect(source.requestId).toHaveBeenCalledTimes(2);
  source.shouldRetainInline.mockReturnValue(false);
  expect(render()).toMatchObject([{ role: 'tools', calls: entries }]);
});

it('continues to render static templates that take only entries', () => {
  const entries = [{ id: 'story', role: 'user' as const, text: 'Story' }];
  const grouper = vi.fn((rows: readonly TimelineEntry[]) => [...rows]);
  renderTimeline({
    ...props(),
    entries,
    transcript: { createGrouper: () => grouper, renderItem: () => null },
  });
  expect(grouper).toHaveBeenCalledWith(entries);
});

it('keeps empty streaming entries out until their text arrives', () => {
  const mapEntry = createNativeEntryMapper();
  const empty = { id: 'streaming', kind: 'assistant' as const, text: '', thinking: '', streaming: true };
  expect(mapEntry(empty)).toEqual([]);
  expect(mapEntry(empty)).toBe(mapEntry(empty));
  expect(mapEntry({ ...empty, text: 'Now visible' })[0]?.text).toBe('Now visible');
});

it('preserves the avatar recorded on each reply, including workflow step history', () => {
  const entry = {
    id: 'reply',
    kind: 'assistant' as const,
    text: 'Done',
    thinking: '',
    streaming: false,
    identity: { profile: 'reviewer', name: 'Bea', icon: 'data:image/png;base64,avatar' },
  };
  expect(nativeEntry(entry)[0]?.author).toEqual({ name: 'Bea', initials: 'BE', icon: entry.identity.icon });
  expect(nativeEntry({ ...entry, identity: { profile: 'reviewer' } })[0]?.author).toEqual({
    name: 'reviewer',
    initials: 'RE',
  });
  expect(nativeEntry({ ...entry, identity: undefined })[0]?.author).toBeUndefined();
});

it('maps a network peer intercom message with its session, host and recipient', () => {
  const [row] = nativeEntry({
    id: 'peer-1',
    kind: 'intercom',
    intent: 'ask',
    name: 'Ops',
    seed: 'Ops',
    role: '',
    text: 'Ready?',
    sessionId: 'host-b/s9',
    senderRole: 'session',
    hostName: 'Build box',
    recipientName: 'Ada',
  });
  expect(row).toMatchObject({
    role: 'intercom',
    peer: true,
    peerHost: 'Build box',
    peerSessionId: 'host-b/s9',
    recipientName: 'Ada',
  });
  expect(row).not.toHaveProperty('senderRole');
});

it('keeps the older-page boundary header while the page loads and after it lands', async () => {
  const { olderPageAnchor } = await import('../src/screens/SessionScreen');
  const { nativeContinuations } = await import('../src/components/senderRuns');
  const user = (id: string, timestamp: number) => ({ id, role: 'user' as const, text: id, timestamp, turnId: 't' });
  let anchor = olderPageAnchor({ loading: false }, true, 'b');
  expect(anchor).toEqual({ loading: true, id: 'b' });
  // The first row changes once the older page prepends; the latched boundary stays.
  anchor = olderPageAnchor(anchor, true, 'a');
  expect(anchor.id).toBe('b');
  anchor = olderPageAnchor(anchor, false, 'a');
  expect(anchor).toEqual({ loading: false, id: 'b' });
  const prepended = [user('a', 0), user('b', 1), user('c', 2)];
  expect([...nativeContinuations(prepended, new Set([anchor.id!]))]).toEqual(['c']);
  expect(olderPageAnchor(anchor, true, 'z')).toEqual({ loading: true, id: 'z' });
});

it("keeps intercom messages in their own named rows, not the person's or the assistant's", () => {
  expect(
    nativeEntry({
      id: 'intercom-1',
      kind: 'intercom',
      intent: 'send',
      name: 'Recovery Owner',
      seed: 'Recovery Owner',
      role: '',
      text: 'Recovery is complete.',
      timestamp: 1_700_000_000_000,
    }),
  ).toEqual([
    {
      id: 'intercom-1',
      role: 'intercom',
      text: 'Recovery is complete.',
      author: { name: 'Recovery Owner', initials: 'RO' },
      intent: 'send',
      timestamp: 1_700_000_000_000,
    },
  ]);
});

describe('composer aside sheet', () => {
  type Footer = ReactElement<{ children?: ReactNode }>;
  const aside = (extra: Partial<SessionScreenProps> = {}): SessionScreenProps => ({
    ...props(),
    ask: undefined,
    promptInput: undefined,
    panel: 'Image canvas',
    retainComposer: true,
    composerAside: true,
    asideLabel: 'landing-hero.png',
    contextItems: [{ source: 'author', id: 'doc', label: 'review \u00b7 review.png', kind: 'file', content: '' }],
    ...extra,
  });
  const sheetOf = (input: SessionScreenProps) => children(input).find((child) => child.type === 'Sheet');
  const contentOf = (input: SessionScreenProps) =>
    (sheetOf(input) as ReactElement<{ children: ReactElement }>).props.children as ReactElement<{
      snapPoints: string[];
      backdrop: boolean;
      keep: boolean;
      background: string;
      footer: Footer;
      children: ReactNode;
    }>;
  const footerParts = (input: SessionScreenProps): ReactElement[] => {
    const inner = Children.toArray(contentOf(input).props.footer.props.children).filter(isValidElement)[0] as
      | Footer
      | undefined;
    return inner ? (Children.toArray(inner.props.children).filter(isValidElement) as ReactElement[]) : [];
  };
  const chipsOf = (elements: ReactElement[]) =>
    elements.find((child) => JSON.stringify(child.props).includes('Remove review'));

  it('moves the composer and chips off the panel into a sheet that opens over it', () => {
    const closed = aside();
    expect(children(closed).some((child) => child.type === 'Composer')).toBe(false);
    expect(chipsOf(children(closed))).toBeUndefined();
    const content = contentOf(closed);
    expect(content.props).toMatchObject({ snapPoints: ['58%'], backdrop: false, keep: true, background: 'bg' });
    const body = Children.toArray(content.props.children).filter(isValidElement) as ReactElement[];
    expect(body.some((child) => (child.type as { type?: { name?: string } }).type?.name === 'SessionTimeline')).toBe(
      true,
    );
    // Nothing mounts in the footer while closed, so the composer's autoFocus waits for the sheet.
    expect(footerParts(closed)).toEqual([]);
  });

  it('holds the chips, the About line and a focused quiet composer while open', () => {
    const onConversationOpenChange = vi.fn();
    const open = aside({ conversationOpen: true, onConversationOpenChange, draft: 'Kept' });
    const sheet = sheetOf(open) as ReactElement<{ open: boolean; onOpenChange: (open: boolean) => void }>;
    expect(sheet.props.open).toBe(true);
    sheet.props.onOpenChange(false);
    expect(onConversationOpenChange).toHaveBeenCalledWith(false);
    const parts = footerParts(open);
    expect(parts.indexOf(chipsOf(parts) as ReactElement)).toBe(0);
    expect(JSON.stringify(parts[1]?.props)).toContain('landing-hero.png');
    const composer = parts[2] as ReactElement<{ quiet: boolean; autoFocus: boolean; value: string }>;
    expect(composer.type).toBe('Composer');
    expect(composer.props).toMatchObject({ quiet: true, autoFocus: true, value: 'Kept' });
    expect(footerParts({ ...open, asideLabel: undefined }).some((child) => child.type === 'Text')).toBe(false);
  });

  it('keeps a question below the panel while closed, and carries it in the open sheet instead', () => {
    const input = aside({ ask: props().ask, promptInput });
    install(input.sessionId);
    expect(docked(input).some((child) => child.type === ToolRendererBoundary)).toBe(true);
    const open = { ...input, conversationOpen: true };
    expect(docked(open).some((child) => child.type === ToolRendererBoundary)).toBe(false);
    const parts = footerParts(open);
    expect(parts.some((child) => child.type === 'Composer')).toBe(false);
    const dock = parts.at(-1) as Footer;
    const frames = inner(dock).filter((child) => child.type === PromptFrame);
    expect(frames).toHaveLength(1);
    expect(inner(frames[0]).some((child) => child.type === ToolRendererBoundary)).toBe(true);
  });

  it('leaves a panel without the aside flag, and a screen without a panel, as before', () => {
    const plain = aside({ composerAside: false, conversationOpen: true });
    expect(sheetOf(plain)).toBeUndefined();
    expect(children(plain).some((child) => child.type === 'Composer')).toBe(true);
    const conversation = aside({ panel: undefined });
    expect(sheetOf(conversation)).toBeUndefined();
    expect(children(conversation).some((child) => child.type === 'Composer')).toBe(true);
  });

  it('surfaces Compacting... in LiveActivity while compaction is active', () => {
    const sid = 'compact-live-session';
    setSessionCompacting(sid, true);
    try {
      const liveActivity = children({ ...props(), sessionId: sid, liveTranscript: true }).find(
        (child) => typeof child.type === 'function' && (child.type as { name?: string }).name === 'LiveActivity',
      );
      expect(liveActivity).toBeDefined();
      const rendered = (liveActivity!.type as (p: unknown) => ReactElement)(liveActivity!.props);
      expect(rendered.type).toBe('ActivityPanel');
      expect((rendered.props as { status?: string }).status).toBe('Compacting...');
    } finally {
      setSessionCompacting(sid, false);
    }
  });
  it('wires older/newer/latest paging and Load earlier on live SessionTimeline, even with zero visible entries', () => {
    const sid = 'paged-native-session';
    const reader = vi.fn(() => true);
    const unbind = bindHistoryReader(sid, reader);
    streamedSessions.setState((set) => new Set([...set, sid]));
    setPagedOlderHistory(sid, { hasMore: true, loading: false });
    setHasNewerHistory(sid, true);
    try {
      // With 0 entries but hasOlderHistory=true, SessionScreen must render SessionTimeline (not EmptyState).
      const tree = children({ ...props(), sessionId: sid, liveTranscript: true });
      const timelineNode = tree.find(
        (child) =>
          typeof child.type === 'object' &&
          child.type !== null &&
          (child.type as { type?: { name?: string } }).type?.name === 'SessionTimeline',
      );
      expect(timelineNode).toBeDefined();
      const rendered = (timelineNode!.type as unknown as { type: (p: unknown) => ReactElement }).type(
        timelineNode!.props,
      );
      const list = Children.toArray((rendered.props as { children?: ReactNode }).children).find(
        (child): child is ReactElement<Record<string, unknown>> => isValidElement(child) && child.type === 'List',
      );
      expect(list).toBeDefined();
      expect(list!.props.hasNewer).toBe(true);
      expect(list!.props.header).toBeDefined();

      (list!.props.onStartReached as () => void)();
      expect(reader).toHaveBeenCalledWith('older');
      (list!.props.onEndReached as () => void)();
      expect(reader).toHaveBeenCalledWith('newer');
      // From a detached window the jump waits for the latest page, so the list does not scroll yet.
      expect((list!.props.onJumpToLatest as () => boolean)()).toBe(true);
      expect(reader).toHaveBeenCalledWith('latest');
      expect(list!.props.catchUp).toEqual({ kind: 'detached', fresh: false });
      expect(list!.props.reducedMotion).toBe(false);
    } finally {
      unbind();
      clearPagedOlderHistory(sid);
      setHasNewerHistory(sid, false);
      streamedSessions.setState((set) => {
        const next = new Set(set);
        next.delete(sid);
        return next;
      });
    }
  });

  it('pages a saved dormant session and mirrors the web history edge states', () => {
    const sid = 'dormant-native-session';
    const reader = vi.fn(() => true);
    const retry = vi.fn(() => true);
    const unbind = bindHistoryReader(sid, reader, () => true, { retry });
    const edge: { hasMore: boolean; loading: boolean; error: string | null; offline: boolean } = {
      hasMore: true,
      loading: false,
      error: null,
      offline: false,
    };
    const listOf = () => {
      const tree = children({ ...props(), sessionId: sid, liveTranscript: false });
      const timelineNode = tree.find(
        (child) =>
          typeof child.type === 'object' &&
          child.type !== null &&
          (child.type as { type?: { name?: string } }).type?.name === 'SessionTimeline',
      );
      expect(timelineNode).toBeDefined();
      const rendered = (timelineNode!.type as unknown as { type: (p: unknown) => ReactElement }).type(
        timelineNode!.props,
      );
      return Children.toArray((rendered.props as { children?: ReactNode }).children).find(
        (child): child is ReactElement<Record<string, unknown>> => isValidElement(child) && child.type === 'List',
      )!;
    };
    const set = (older: Partial<typeof edge>, extra: Record<string, unknown> = {}) =>
      dashboard.setPagedHistory(sid, {
        older: { ...edge, ...older },
        newer: { ...edge, hasMore: false },
        canPage: true,
        turnHeadMissing: false,
        newerActivityWhileDetached: false,
        activityRuns: {},
        ...extra,
      } as Parameters<typeof dashboard.setPagedHistory>[1]);
    try {
      // Idle: not live, yet the reader pages, so the top edge and auto-fill are wired.
      set({});
      let list = listOf();
      expect(list.props.loadingStart).toBe(false);
      expect(list.props.startBlocked).toBe(false);
      (list.props.onStartReached as () => void)();
      expect(reader).toHaveBeenCalledWith('older');
      expect(JSON.stringify(list.props.header)).toContain('Load earlier');

      set({ loading: true });
      list = listOf();
      expect(list.props.loadingStart).toBe(true);
      expect(JSON.stringify(list.props.header)).toContain('Loading earlier messages');

      set({ error: 'boom' });
      list = listOf();
      expect(list.props.startBlocked).toBe(true);
      expect(JSON.stringify(list.props.header)).toContain('Could not load earlier messages');
      const header = list.props.header as ReactElement<{ children: ReactNode }>;
      const tryAgain = Children.toArray(header.props.children).find(
        (child): child is ReactElement<{ onPress: () => void }> => isValidElement(child) && child.type === 'Button',
      )!;
      tryAgain.props.onPress();
      expect(retry).toHaveBeenCalledWith('older');

      set({ error: 'link_closed', offline: true });
      list = listOf();
      expect(list.props.startBlocked).toBe(true);
      expect(JSON.stringify(list.props.header)).toContain('Offline. Earlier messages will load when reconnected.');
    } finally {
      unbind();
      clearPagedOlderHistory(sid);
    }
  });

  it('keeps message-presentation tools standalone in createToolGrouper', () => {
    const grouper = createToolGrouper((entry) => entry.toolName !== 'narrate');
    const entries = [
      { id: 't1', role: 'tool' as const, toolName: 'read', text: 'a' },
      { id: 't2', role: 'tool' as const, toolName: 'read', text: 'b' },
      { id: 'n1', role: 'tool' as const, toolName: 'narrate', text: 'hello' },
      { id: 'n2', role: 'tool' as const, toolName: 'narrate', text: 'world' },
      { id: 't3', role: 'tool' as const, toolName: 'bash', text: 'c' },
      { id: 't4', role: 'tool' as const, toolName: 'bash', text: 'd' },
    ];
    const grouped = grouper(entries);
    expect(grouped.map((entry) => entry.id)).toEqual(['tools:t1', 'n1', 'n2', 'tools:t3']);
  });

  it('shows the offline notice with read-only copy when the session is readOnly or stopped', () => {
    const onRestore = vi.fn();
    const readOnlyOffline = children({ ...props(), readOnly: true, offline: { onRestore } }).find(
      (child) => (child.props as { accessibilityLiveRegion?: string }).accessibilityLiveRegion === 'polite',
    );
    expect(readOnlyOffline).toBeDefined();
    expect(JSON.stringify(readOnlyOffline)).toContain('Po on your computer is not connected.');
    expect(JSON.stringify(readOnlyOffline)).not.toContain('Your message is kept.');

    const stoppedOffline = children({
      ...props(),
      stopped: { onWake: vi.fn(), waking: false, folder: '' },
      offline: { onRestore },
    }).find((child) => (child.props as { accessibilityLiveRegion?: string }).accessibilityLiveRegion === 'polite');
    expect(stoppedOffline).toBeDefined();
    expect(JSON.stringify(stoppedOffline)).toContain('Po on your computer is not connected.');
    expect(JSON.stringify(stoppedOffline)).not.toContain('Your message is kept.');
  });
});

it('leases a bounded preview or a pageable thread and releases each on cleanup', () => {
  const subscribe = vi.spyOn(dashboard, 'subscribeThread').mockImplementation(() => undefined);
  const unsubscribe = vi.spyOn(dashboard, 'unsubscribeThread').mockImplementation(() => undefined);
  const key = dashboard.threadStoreKey('owner', 'run');
  const reader = vi.fn(() => true);
  const unbind = bindHistoryReader(key, reader);
  setPagedOlderHistory(key, { hasMore: true, loading: false });
  setHasNewerHistory(key, true);
  try {
    for (const limit of [2, undefined]) {
      vi.mocked(useEffect).mockClear();
      const slotProps = nativeSlotProps('owner', {}, vi.fn(), undefined, {
        ownerLiveStatus: {
          authorization: 'read-only',
          authGeneration: 'g',
          connection: 'connected',
          freshness: 'live',
        },
      });
      const tree = NativeTranscript({ sessionId: 'owner', threadId: 'run', options: { limit }, slotProps });
      const release = vi.mocked(useEffect).mock.calls[0]![0]();
      expect(subscribe).toHaveBeenLastCalledWith('owner', 'run', limit === undefined ? undefined : 8);
      const list = tree.props.children.props;
      if (limit === undefined) {
        list.onStartReached();
        list.onEndReached();
        expect(reader.mock.calls).toEqual([['older'], ['newer']]);
      } else {
        expect(list.onStartReached).toBeUndefined();
        expect(list.onEndReached).toBeUndefined();
      }
      release?.();
      expect(unsubscribe).toHaveBeenCalledWith('owner', 'run');
    }
    expect(unsubscribe).toHaveBeenCalledTimes(2);
  } finally {
    unbind();
    clearPagedOlderHistory(key);
    setHasNewerHistory(key, false);
    subscribe.mockRestore();
    unsubscribe.mockRestore();
  }
});

describe('native switch decisions', () => {
  const change = {
    id: 'held',
    phase: 'failed' as const,
    held: true,
    retryable: true,
    from: { preset: ['Chat'] },
    to: { preset: ['Review'] },
    actual: { preset: ['Chat'] },
  };
  const render = (props: Parameters<typeof SwitchNotice>[0]) =>
    Children.toArray(SwitchNotice(props).props.children).filter(isValidElement) as ReactElement<{
      children: string;
      disabled: boolean;
      onPress: () => void;
    }>[];
  it('shows only applicable recovery actions and gates both on an acknowledgement', () => {
    const onRetry = vi.fn();
    const onDismiss = vi.fn(async () => true);
    const waiting = render({ change, heldCount: 2, onRetry, onDismiss, pending: true });
    expect(waiting[0]!.props.children).toContain('2 messages waiting');
    expect(waiting.slice(1).map((item) => item.props.children)).toEqual(['Retry', 'Keep Chat and send']);
    for (const item of waiting.slice(1)) {
      expect(item.props.disabled).toBe(true);
      item.props.onPress();
    }
    expect(onRetry).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
    const allowed = render({ change: { ...change, retryable: false }, onRetry, onDismiss });
    expect(allowed).toHaveLength(2);
    allowed[1]!.props.onPress();
    allowed[1]!.props.onPress();
    expect(onDismiss).toHaveBeenCalledOnce();
    const resolved = render({ change: { ...change, resolution: 'dismissed' }, onRetry, onDismiss });
    expect(resolved.map((item) => item.props.children)).toEqual(['Already resolved']);
  });
  it('distinguishes a restart from a partial read-back', () => {
    const restored = { ...change, restored: true };
    expect(render({ change: restored })[0]!.props.children).toContain('interrupted by a restart');
    const partial = render({ change: { ...restored, actual: { preset: ['Support'] } }, onDismiss: async () => true });
    expect(partial[0]!.props.children).toContain('Some settings changed');
    expect(partial[1]!.props.children).toBe('Send with these settings');
  });
  it('keeps a cross-device hold intact unless the person explicitly sends', () => {
    const onSend = vi.fn(async () => true);
    const actions = Children.toArray(render({ remote: 'Review', onSend })[1]!.props.children).filter(
      isValidElement,
    ) as ReactElement<{ onPress: () => void }>[];
    actions[1]!.props.onPress();
    expect(onSend).not.toHaveBeenCalled();
    actions[0]!.props.onPress();
    expect(onSend).toHaveBeenCalledOnce();
    const input = { ...props(), sessionId: 'remote-hold', liveTranscript: true };
    sessionStoreFor(input.sessionId).setState((state) => ({
      ...state,
      settingsSwitch: {
        id: 'remote',
        phase: 'complete',
        from: { preset: ['Chat'] },
        to: { preset: ['Review'] },
        retryable: false,
        winners: { preset: { requestId: 'from-elsewhere', revision: 2 } },
      },
      entries: [{ kind: 'queued', id: 'held', text: 'Hello', settingsMismatch: true }],
    }));
    const notice = (readOnly: boolean) =>
      children({ ...input, readOnly }).find((child) => (child.props as { remote?: string }).remote);
    expect(notice(false)?.props).toMatchObject({
      remote: 'Review',
      preview: 'Hello',
      pending: false,
      onSend: expect.any(Function),
    });
    expect(notice(true)?.props).toMatchObject({ onSend: undefined });
    sessionStoreFor(input.sessionId).setState((state) => ({
      ...state,
      fastMode: true,
      settingsSwitch: {
        ...state.settingsSwitch!,
        winners: {
          ...state.settingsSwitch!.winners,
          fast: { requestId: 'older', revision: 1 },
          'mode:plan': { requestId: 'disabled', revision: 3 },
        },
      },
    }));
    const label = (notice(false)!.props as { remote: string }).remote;
    expect(label).toContain('Review');
    expect(label).toContain('Fast on');
    expect(label).toContain('Plan off');
  });
});

describe('native catch-up cues', () => {
  it('defers scrollToEnd from a detached window until the latest page commits, honouring reduced motion', () => {
    const pending = { current: false };
    const request = vi.fn(() => true);
    expect(startLatestJump(pending, true, request)).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
    const scrollToEnd = vi.fn();
    const announce = vi.fn();
    // Still detached: the tail page has not committed, so nothing scrolls.
    settleLatestJump(pending, true, false, scrollToEnd, announce);
    expect(scrollToEnd).not.toHaveBeenCalled();
    settleLatestJump(pending, false, true, scrollToEnd, announce);
    expect(scrollToEnd).toHaveBeenCalledWith({ animated: false });
    expect(announce).toHaveBeenCalledTimes(1);
    // Settled once; later commits do not scroll again.
    settleLatestJump(pending, false, true, scrollToEnd, announce);
    expect(scrollToEnd).toHaveBeenCalledTimes(1);

    // In the live window the list scrolls at once, animated unless motion is reduced.
    expect(startLatestJump(pending, false, request)).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
    expect(startLatestJump(pending, true, () => false)).toBe(false);
    settleLatestJump(pending, false, false, scrollToEnd, announce);
    expect(scrollToEnd).toHaveBeenCalledTimes(1);
    const animated = { current: true };
    settleLatestJump(animated, false, false, scrollToEnd, announce);
    expect(scrollToEnd).toHaveBeenLastCalledWith({ animated: true });
  });

  it('maps every catch-up state for the list, per viewport', () => {
    const base = {
      entryIds: ['a', 'b', 'c'],
      lastSeenEntryId: 'c',
      following: false,
      hasNewerHistory: false,
      newerActivityWhileDetached: false,
      streaming: false,
      distanceFromBottom: 0,
      viewportHeight: 1,
    };
    expect(nativeCatchUp({ ...base, following: true })).toEqual({ kind: 'live' });
    expect(nativeCatchUp({ ...base, lastSeenEntryId: 'a' })).toEqual({ kind: 'unread', count: 2 });
    // A second viewport on the same rows that has caught up shows nothing.
    expect(nativeCatchUp({ ...base, lastSeenEntryId: 'c' })).toEqual({ kind: 'live' });
    expect(nativeCatchUp({ ...base, streaming: true })).toEqual({ kind: 'streaming' });
    expect(nativeCatchUp({ ...base, hasNewerHistory: true })).toEqual({ kind: 'detached', fresh: false });
    expect(nativeCatchUp({ ...base, hasNewerHistory: true, newerActivityWhileDetached: true })).toEqual({
      kind: 'detached',
      fresh: true,
    });
    expect(nativeCatchUp({ ...base, distanceFromBottom: 2 })).toEqual({ kind: 'away' });
  });
});

const grant: SessionLiveStatus = {
  connection: 'connected',
  freshness: 'live',
  authorization: 'interactive',
  authGeneration: 'gen',
};
function childInput(): ChildConversationScreenProps {
  const ownerSessionId = 'child-owner';
  return {
    ownerSessionId,
    foreground: true,
    ownerLiveStatus: grant,
    childSourceLiveStatus: grant,
    slotProps: nativeSlotProps(ownerSessionId, {}, vi.fn(), vi.fn(), { canInteract: true, ownerLiveStatus: grant }),
    spec: {
      source: { kind: 'thread', threadId: 'child-thread' },
      identity: { name: 'Planner', shortId: '#1234' },
      steer: {
        draftTarget: { kind: 'team-run', hostId: 'host', key: 'run' },
        placeholder: 'Guide Planner',
        send: vi.fn(),
      },
    },
  };
}
function childTree(input: ChildConversationScreenProps) {
  const body = ChildConversationScreen(input)!;
  return inner((body.type as (props: ChildConversationScreenProps) => ReactElement)(body.props));
}
it('rechecks Copy, scopes Quote, and never mounts a parent composer or rewind action', () => {
  const input = childInput();
  let live = grant;
  input.slotProps!.resolveSessionLiveStatus = () => live;
  const tree = childTree(input);
  expect(tree.some((el) => el.type === ChildGuidanceComposer)).toBe(true);
  expect(tree.some((el) => el.type === 'Composer')).toBe(false);
  const sheet = tree.find((el) => el.type === MessageActionsSheet)!.props as MessageActionsSheetProps;
  expect(sheet.actions).toEqual([]);
  expect(sheet.rewind).toBeUndefined();
  sheet.onQuote?.('quoted');
  expect(
    childDraftStore.read({
      ownerSessionId: input.ownerSessionId,
      target: input.spec.steer!.draftTarget,
      authGeneration: 'gen',
    }).text,
  ).toContain('quoted');
  childDraftStore.clear();
  live = { ...grant, authorization: 'cached-authorized' };
  const cached = childTree({ ...input, ownerLiveStatus: live, childSourceLiveStatus: live });
  expect(cached.some((el) => el.type === ChildGuidanceComposer)).toBe(false);
  const cachedSheet = cached.find((el) => el.type === MessageActionsSheet)!.props as MessageActionsSheetProps;
  expect(cachedSheet.onQuote).toBeUndefined();
  cachedSheet.onCopy?.('allowed');
  expect(setStringAsync).toHaveBeenCalledWith('allowed');
  live = { ...grant, authorization: 'denied' };
  sheet.onCopy?.('private');
  expect(setStringAsync).not.toHaveBeenCalledWith('private');
  expect(ChildConversationScreen(input)?.type).toBe('EmptyState');
  expect(input.slotProps!.appendComposerDraft).not.toHaveBeenCalled();
});
function cardProps(node: ReactNode) {
  const boundary = node as ReactElement<{
    children: (failed: boolean) => ReactElement<{ props: ToolMessageRenderProps }>;
  }>;
  return boundary.props.children(false).props.props;
}
it('isolates activity, outputs, nested cards and compact previews without rebinding live feedback', () => {
  const input = childInput();
  const seen: ToolMessageRenderProps[] = [];
  const retention = { subscribe: vi.fn(), shouldRetainInline: vi.fn(() => true) };
  const renderer = vi.fn(() => ({
    tools: ['read'],
    message: () => null,
    inlineRetentionSource: retention,
    activity: (p: ToolMessageRenderProps) => {
      seen.push(p);
      return ['read'];
    },
    outputs: (p: ToolMessageRenderProps) => {
      seen.push(p);
      return [];
    },
  }));
  input.sessionToolRenderer = renderer;
  const key = dashboard.threadStoreKey(input.ownerSessionId, 'child-thread');
  const store = sessionStoreFor(key);
  const before = store.state;
  store.setState((s) => ({
    ...s,
    entries: [
      {
        kind: 'tool',
        id: 'row',
        name: 'read',
        toolCallId: 'read',
        result: null,
        args: {},
        running: false,
        isError: false,
        output: '',
        argSummary: '',
      },
    ],
  }));
  try {
    const tree = childTree(input);
    const timeline = tree.find((el) => (el.type as { type?: { name: string } }).type?.name === 'SessionTimeline')!
      .props as {
      transcriptKey: string;
      contentSessionId: string;
      activityOf: (entry: TimelineEntry) => readonly string[];
    };
    expect(timeline.transcriptKey).toBe(key);
    expect(timeline.contentSessionId).toBe(input.ownerSessionId);
    const full = renderTimeline(props(), tree);
    const preview = NativeTranscript({
      sessionId: input.ownerSessionId,
      threadId: 'child-thread',
      slotProps: input.slotProps,
      sessionToolRenderer: renderer,
      options: { limit: 1 },
    });
    const call = { toolName: 'read', args: {}, result: null, isError: false };
    for (const surface of [full, preview]) {
      const list = inner(surface).find((el) => el.type === 'List')!.props as {
        data: TimelineEntry[];
        renderItem: (entry: TimelineEntry) => ReactElement<{ renderTool: (entry: TimelineEntry) => ReactNode }>;
      };
      const entry = list.data[0]!;
      expect(entry.id).toBe('row');
      const card = cardProps(list.renderItem(entry).props.renderTool(entry));
      seen.push(card);
      const nested = cardProps(card.renderTool?.(call));
      seen.push(nested);
      expect(nested.renderTool).toBeUndefined();
      card.toolOutputs?.(call);
      card.toolActivity?.(call);
      expect(timeline.activityOf(entry)).toEqual(['read']);
    }
    expect(seen).toHaveLength(10);
    expect(retention.shouldRetainInline).not.toHaveBeenCalled();
    for (const p of seen) {
      expect(p).toMatchObject({ sessionId: input.ownerSessionId, canInteract: false, toolInteraction: 'inspect' });
      expect(p.slotData({ slot: 'test' })).toEqual([]);
      p.appendComposerDraft('no');
    }
    expect(input.slotProps!.appendComposerDraft).not.toHaveBeenCalled();
    expect(renderer).toHaveBeenCalledWith(input.ownerSessionId, 'read', {}, undefined);
    const unknown = NativeTranscript({
      sessionId: input.ownerSessionId,
      threadId: 'child-thread',
      options: { limit: 1 },
    });
    expect(unknown.props.children.props.data).toEqual([]);
  } finally {
    store.setState(() => before);
  }
});

it('keeps the independent People-only dock beside a claimed prompt without mounting the assistant composer', () => {
  const input = props();
  install(input.sessionId);
  const people = {
    hasOtherMember: true,
    value: 'private',
    onChangeText: vi.fn(),
    onSend: vi.fn(),
    disabled: false,
    assistantOff: false,
    selected: false,
    onSelect: vi.fn(),
    entries: [],
  };
  input.collaboration = { team: true, people };
  expect(boundary(input)).toBeDefined();
  const solo = { ...input, collaboration: { team: true, people: { ...people, hasOtherMember: false } } };
  expect(children(solo).some((child) => child.type === PeopleDock)).toBe(false);
  const soloComposer = children({ ...solo, ask: undefined, promptInput: undefined }).find(
    (child) => child.type === 'Composer',
  );
  expect(soloComposer?.props).toMatchObject({ destination: { people: { hasOtherMember: false } } });
  const dock = children(input).find((child) => child.type === PeopleDock);
  expect(dock?.props).toMatchObject({ people, locked: true });
  expect(children(input).some((child) => child.type === 'Composer')).toBe(false);
  expect(children({ ...input, readOnly: true }).some((child) => child.type === PeopleDock)).toBe(false);
  const normal = { ...input, ask: undefined, promptInput: undefined };
  expect(JSON.stringify(children(normal).find((child) => child.type === 'Composer')?.props)).not.toContain('private');
  expect(
    children({ ...normal, collaboration: { people, team: true, approvalPending: true } }).find(
      (child) => child.type === PeopleDock,
    )?.props,
  ).toMatchObject({ locked: true });
  people.selected = true;
  expect(children(normal).find((child) => child.type === PeopleDock)?.props).toMatchObject({ locked: false });
  people.selected = false;
  people.assistantOff = true;
  expect(children(normal).find((child) => child.type === PeopleDock)?.props).toMatchObject({ locked: true });
  expect(input.onSend).not.toHaveBeenCalled();
});

it('attributes only anonymous team history and renders private messages outside assistant rows', () => {
  const history = (team: boolean) => {
    const people = {
      value: '',
      onChangeText: vi.fn(),
      onSend: vi.fn(),
      disabled: false,
      assistantOff: false,
      selected: false,
      onSelect: vi.fn(),
      entries: [{ id: 'secret', text: 'private journal' }],
    };
    const timeline = children({
      ...props(),
      entries: [
        { id: 'legacy', role: 'user', text: 'old' },
        { id: 'named', role: 'user', text: 'new', author: { name: 'Priya', initials: 'P' } },
      ],
      collaboration: { team, people },
    }).find((child) => (child.type as { type?: { name?: string } }).type?.name === 'SessionTimeline')!;
    const view = (timeline.type as unknown as { type: (p: unknown) => ReactElement }).type(timeline.props);
    const list = inner(view).find((child) => child.type === 'List') as ReactElement<{
      data: unknown[];
      footer: ReactElement;
    }>;
    expect(JSON.stringify(list.props.footer)).toContain('private journal');
    expect(JSON.stringify(list.props.data)).not.toContain('private journal');
    return list.props.data;
  };
  expect(history(true)).toMatchObject([{ author: { name: 'Sender not recorded' } }, { author: { name: 'Priya' } }]);
  expect(history(false)[0]).not.toHaveProperty('author');
});
