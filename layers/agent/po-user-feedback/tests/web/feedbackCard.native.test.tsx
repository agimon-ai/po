import { isValidElement, type ReactElement } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
const hooks = vi.hoisted(() => ({ values: [] as unknown[], index: 0 }));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useMemo: (factory: () => unknown) => factory(),
  useCallback: (callback: unknown) => callback,
  useSyncExternalStore: (subscribe: (listener: () => void) => () => void, read: () => unknown) => {
    const stop = subscribe(() => undefined);
    stop();
    return read();
  },
  useEffect: (effect: () => (() => void) | void) => {
    const stop = effect();
    stop?.();
  },
  useRef: () => ({ current: null }),
  useState: (initial: unknown) => {
    const index = hooks.index++;
    if (!(index in hooks.values))
      hooks.values[index] = typeof initial === 'function' ? (initial as () => unknown)() : initial;
    return [
      hooks.values[index],
      (value: unknown) => {
        hooks.values[index] = value;
      },
    ];
  },
}));
vi.mock('@agimon-ai/po-core/native', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-core/native')>();
  return { ...actual, useT: () => actual.t, ownComputerRuntimes: () => [] };
});
vi.mock('@agimon-ai/po-native-components', () => ({
  Button: 'Button',
  MessageItemStatus: 'MessageItemStatus',
  EmptyState: 'EmptyState',
  LoadingState: 'LoadingState',
  CloseIcon: 'CloseIcon',
  MessageIcon: 'MessageIcon',
  fontOf: () => undefined,
  ChevronDownIcon: 'ChevronDownIcon',
  ChevronUpIcon: 'ChevronUpIcon',
  Markdown: 'Markdown',
  SectionLabel: 'SectionLabel',
  selectionTick: () => undefined,
  Textarea: 'Textarea',
}));
vi.mock('react-native', () => ({ View: 'View', Text: 'Text', ScrollView: 'ScrollView', Pressable: 'Pressable' }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
import {
  SINGLE,
  FIXED_NOW,
  usePhoneFeedback,
  useTripQuestion,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/feedback.fixtures';
import {
  FeedbackCard,
  FeedbackQueue,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/FeedbackQueue.native';
import {
  chooseOption,
  emptyDraft,
  setCustom,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/questionnaireDraft';
function nodes(value: unknown): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!isValidElement<Record<string, unknown>>(value)) return [];
  return [value, ...nodes(value.props.children)];
}
beforeEach(() => {
  hooks.values = [];
  hooks.index = 0;
});
it('keeps a custom draft on refusal, labels Decline/Submit, and exposes busy while awaiting acknowledgment', async () => {
  let resolve: (error: string | undefined) => void = () => undefined;
  const onAnswer = vi.fn(
    () =>
      new Promise<string | undefined>((done) => {
        resolve = done;
      }),
  );
  const onDecline = vi.fn(async () => undefined);
  const props = {
    item: SINGLE,
    now: FIXED_NOW,
    startDraft: setCustom(emptyDraft(1), 0, 'My own direction'),
    onAnswer,
    onDecline,
    onDismiss: vi.fn(async () => 'Could not dismiss this question.'),
  };
  const render = () => {
    hooks.index = 0;
    const card = FeedbackCard(props);
    const form = nodes(card).find(
      (node) => typeof node.type === 'function' && /^Questionnaire(Form|View)$/.test(node.type.name),
    )!;
    const Form = form.type as (props: typeof form.props) => ReactElement;
    return { card, form, body: Form(form.props) };
  };
  const first = render();
  const dismissButton = (card: ReactElement) =>
    nodes(card).find((node) => node.props['accessibilityLabel'] === 'Dismiss question')!;
  expect(dismissButton(first.card).props.disabled).toBe(false);
  (dismissButton(first.card).props.onPress as () => void)();
  expect(dismissButton(render().card).props.disabled).toBe(true);
  await Promise.resolve();
  expect(props.onDismiss).toHaveBeenCalledWith(SINGLE);
  expect(onDecline).not.toHaveBeenCalled();
  expect(nodes(render().card).some((node) => node.props.children === 'Could not dismiss this question.')).toBe(true);
  const submit = nodes(first.body).find((node) => node.props.testID === 'questionnaire-submit')!;
  expect(submit.props.children).toBe('Submit');
  (submit.props.onPress as () => void)();
  expect(onAnswer).toHaveBeenCalledWith(SINGLE, [
    expect.objectContaining({ kind: 'custom', answer: 'My own direction' }),
  ]);
  const busy = render();
  expect(nodes(busy.body).find((node) => node.props.testID === 'questionnaire-submit')!.props.disabled).toBe(true);
  resolve('Refused. Your draft is kept.');
  await Promise.resolve();
  await Promise.resolve();
  const refused = render();
  expect(nodes(refused.body).find((node) => node.props.testID === 'questionnaire-custom')!.props.value).toBe(
    'My own direction',
  );
  expect(nodes(refused.card).some((node) => node.props.children === 'Refused. Your draft is kept.')).toBe(true);
  const decline = nodes(refused.body).find((node) => node.props.testID === 'questionnaire-cancel')!;
  expect(decline.props.children).toBe('Decline');
  (decline.props.onPress as () => void)();
  await Promise.resolve();
  expect(onDecline).toHaveBeenCalledWith(SINGLE);
});

import { toolMessagePropsFixture, slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';

import { HomeFeedback } from '../../src/extensions/workspaces/sessions/(frontend)/_components/HomeFeedback.native';
import { FeedbackActivityFill } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/FeedbackActivityFill.native';
import { FeedbackActivityEntry } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/FeedbackReviewFill.native';
import { HomeFeedbackFill } from '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/HomeFeedbackFill.native';

it('switches the queue without discarding card identities, handles empty Home, and wires both fill actions', async () => {
  const onAnswer = vi.fn(async () => undefined);
  const onDecline = vi.fn(async () => undefined);
  const items = [SINGLE, { ...SINGLE, key: 'other', card: { ...SINGLE.card, id: 'other' } }];
  const props = { items, now: FIXED_NOW, onAnswer, onDecline, onDismiss: vi.fn() };
  const queue = FeedbackQueue(props);
  const buttons = nodes(queue).filter((node) => node.props.children === 'Next' || node.props.children === 'Previous');
  expect(buttons).toHaveLength(2);
  (buttons[1]!.props.onPress as () => void)();
  hooks.index = 0;
  const next = FeedbackQueue(props);
  expect(nodes(next).find((node) => node.props.children === 'Next')!.props.disabled).toBe(true);
  (buttons[0]!.props.onPress as () => void)();
  expect(HomeFeedback({ ...props, items: [] })).toBeNull();
  expect(HomeFeedback(props)).not.toBeNull();
  expect(FeedbackQueue({ ...props, items: [] })).not.toBeNull();
  hooks.index = 0;
  // One question has nowhere to go; the queue spends no row on navigation.
  expect(nodes(FeedbackQueue({ ...props, items: [SINGLE] })).some((node) => node.props.children === 'Next')).toBe(
    false,
  );
  const slot = slotPropsFixture({ sessionId: 'session-story' }).props;
  const activity = FeedbackActivityFill(slot)!;
  expect(await activity.props.onAnswer({ sessionId: '', card: SINGLE.card }, [])).toContain('unavailable');
  expect(await activity.props.onDecline({ sessionId: '', card: SINGLE.card })).toContain('unavailable');
  expect(await activity.props.onAnswer(SINGLE, [])).toContain('not connected');
  expect(await activity.props.onDecline(SINGLE)).toContain('not connected');
  const home = HomeFeedbackFill(slot);
  expect(await home.props.onAnswer(SINGLE, [])).toContain('not connected');
  expect(await home.props.onDecline(SINGLE)).toContain('not connected');
});

it('keeps Dismiss reachable when folded until server settlement even with clock skew', () => {
  const props = { item: SINGLE, startCollapsed: true, onAnswer: vi.fn(), onDecline: vi.fn(), onDismiss: vi.fn() };
  for (const now of [FIXED_NOW, SINGLE.card.expiresAt]) {
    hooks.index = 0;
    const card = FeedbackCard({ ...props, now });
    const button = nodes(card).find((node) => node.props['accessibilityLabel'] === 'Dismiss question')!;
    expect(button.props.disabled).toBe(false);
  }
});

import type { FeedbackQueueItem } from '../../src/extensions/workspaces/sessions/(frontend)/_components/FeedbackQueue.types';
import {
  presentation,
  feedbackActivity,
  refreshFeedback,
  startFeedbackRuntime,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/feedbackActivityStore.native';
import { AskUserQuestionToolMessage } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/AskUserQuestionToolMessage.native';

it('retains only verified receipts, shares drafts on remount, and restores the editable card after failed focus', async () => {
  const { sessionId, card } = SINGLE;
  const entry = {
    id: 'entry',
    name: 'ask_user_question',
    toolCallId: 'direct',
    result: { content: [], details: { id: card.id } },
  };
  const { inlineRetentionSource: retention, attentionCountSource: counts } = presentation;
  const listener = vi.fn();
  const stop = retention.subscribe(sessionId, listener);
  expect(retention.shouldRetainInline(sessionId, entry)).toBe(false);
  feedbackActivity.update(sessionId, () => ({ cards: [card] }));
  expect(listener).toHaveBeenCalled();
  expect(counts.getSnapshot(sessionId)).toBe(1);
  expect(retention.shouldRetainInline(sessionId, entry)).toBe(true);
  expect(retention.requestId?.(sessionId, entry)).toBe(card.id);
  expect(retention.requestId?.(sessionId, { ...entry, name: 'exec' })).toBeUndefined();
  const slot = slotPropsFixture({ sessionId }).props;
  const focus = vi.fn(async () => false);
  const bridge = { focus, subscribe: () => () => undefined, isVisible: () => true, resolve: () => entry.id };
  const tool = {
    ...toolMessagePropsFixture({ toolName: entry.name }).props,
    sessionId,
    toolCallId: entry.toolCallId,
    result: entry.result,
  };
  const inspected = AskUserQuestionToolMessage({ ...tool, toolInteraction: 'inspect' });
  expect(inspected.props.children).toBe('Question sent (read-only)');
  expect(nodes(inspected).some((node) => node.type === FeedbackCard)).toBe(false);
  const inline = AskUserQuestionToolMessage(tool);
  const inlineItem = nodes(inline).find((node) => node.type === FeedbackCard)!.props.item as FeedbackQueueItem;
  inlineItem.control!.edit(({ answers }) => ({ step: 0, answers: setCustom(answers, 0, 'My draft') }));
  expect(FeedbackActivityFill({ ...slot, transcriptEntry: bridge })).toBeNull();
  const away = FeedbackActivityFill({ ...slot, transcriptEntry: { ...bridge, isVisible: () => false } })!;
  const item = away.props.items[0] as FeedbackQueueItem;
  expect(item.control?.draft.answers[0]?.custom).toBe('My draft');
  expect(item.onReturn).toBeDefined();
  const render = () => {
    hooks.index = 0;
    return FeedbackCard({ item, ...presentation.actions });
  };
  const compact = render();
  expect(nodes(compact).some((node) => node.props.children === 'Draft: My draft')).toBe(true);
  const button = nodes(compact).find((node) => node.props.children === 'Return to question')!;
  (button.props.onPress as () => void)();
  await Promise.resolve();
  expect(focus).toHaveBeenCalledWith(sessionId, entry.id);
  expect(nodes(render()).some((node) => node.props.children === 'Return to question')).toBe(false);
  const missing = FeedbackActivityFill({ ...slot, transcriptEntry: { ...bridge, resolve: () => undefined } })!;
  expect(missing.props.items[0].onReturn).toBeUndefined();
  await presentation.actions.onDismiss(item);
  expect(presentation.item(sessionId, card).control?.error).toContain('not connected');
  feedbackActivity.drop(sessionId);
  expect(retention.shouldRetainInline(sessionId, entry)).toBe(false);
  expect(counts.getSnapshot(sessionId)).toBe(0);
  expect(AskUserQuestionToolMessage(tool).props.children).toBe('Question sent');
  stop();
});

it('edits durable options, custom answers and notes without touching the legacy dialog', () => {
  const fixture = useTripQuestion(false, true);
  const sessionId = fixture.sessionId;
  const card = { ...fixture.card, questions: [...fixture.card.questions, ...fixture.card.questions] };
  feedbackActivity.update(sessionId, () => ({ cards: [card] }));
  const item = () => presentation.item(sessionId, card);
  const render = () => {
    hooks.index = 0;
    const tree = FeedbackCard({ item: item(), ...presentation.actions });
    const child = (parent: unknown, name: string) => {
      const node = nodes(parent).find((node) => typeof node.type === 'function' && node.type.name === name)!;
      return (node.type as (props: typeof node.props) => ReactElement)(node.props);
    };
    const form = child(tree, 'QuestionnaireView');
    const body = form;
    return (id: string) => nodes(body).find((node) => node.props['testID'] === id)!.props;
  };
  const choose = render()('questionnaire-option-0');
  (choose.onPress as () => void)();
  expect(item().control?.draft.step).toBe(1);
  expect(item().control?.draft.answers[0]?.selected).toEqual(['Kiama']);
  const input = render()('questionnaire-custom');
  expect(input.autoFocus).toBe(false);
  (input.onChangeText as (value: unknown) => void)('Beach');
  const notes = render()('questionnaire-notes');
  (notes.onChangeText as (value: unknown) => void)('By train');
  expect(item().control?.draft.answers[1]).toMatchObject({ custom: 'Beach', notes: 'By train' });
  const revised = { ...card, revision: 2 };
  feedbackActivity.update(sessionId, (state) => ({ ...state, cards: [revised] }));
  const changed = FeedbackCard({ item: presentation.item(sessionId, revised), ...presentation.actions });
  expect(
    nodes(changed).some((node) => node.props.children === 'This question changed. Review it and answer again.'),
  ).toBe(true);
  feedbackActivity.drop(sessionId);
});

it('projects the attached app snapshot and shares its editable choice without submitting it', async () => {
  const target = usePhoneFeedback();
  const { sessionId } = target;
  const card = { ...target.card, workspaceName: 'Personal', sessionName: 'Voice' };
  const invoke = vi.fn(async () => ({ cards: [card], nextOffset: null }));
  const stop = startFeedbackRuntime({ invokeServerMethod: invoke, onHubConnected: () => vi.fn() } as never);
  try {
    await refreshFeedback(sessionId);
    const openSession = vi.fn();
    const slot = { ...slotPropsFixture({ sessionId }).props, openSession };
    const home = (): FeedbackQueueItem => HomeFeedbackFill(slot).props.items[0];
    const activity = (): FeedbackQueueItem => FeedbackActivityFill(slot)!.props.items[0];
    expect(home().origin).toBe(target.origin);
    home().onOpenSession?.();
    expect(openSession).toHaveBeenCalledWith(sessionId);
    expect(activity().control?.draft.answers[0]?.selected).toEqual([]);
    activity().control?.edit((draft) => ({ ...draft, answers: chooseOption(draft.answers, 0, 'Follow along', false) }));
    await refreshFeedback(sessionId);
    expect(home().control).toMatchObject({ draft: target.control?.draft, status: 'ready', hasOtherVersions: false });
    expect(home().card.questions).toMatchObject(target.card.questions);
    for (const call of invoke.mock.calls) expect(call).toEqual([expect.objectContaining({ method: 'snapshot' })]);
  } finally {
    stop();
    feedbackActivity.drop(sessionId);
  }
});

it('opens one exact question from saved state, never a sibling, and reports a changed, handled or unread one', async () => {
  const { sessionId, card } = SINGLE;
  let cards = [{ ...card, id: 'sibling' }, card];
  const invoke = vi.fn(async () => ({ cards: cards.map((entry) => ({ ...entry, sessionId })), nextOffset: null }));
  // The test effect unmounts at once, so settle the check the way a mounted one would.
  const settled = async (read: boolean, revision = card.revision) => {
    const entry = FeedbackActivityEntry({
      ...slotPropsFixture({ sessionId }).props,
      reviewTarget: { kind: 'feedback', id: card.id, revision },
    });
    hooks.values = [0, { key: JSON.stringify([sessionId, card.id, revision]), attempt: 0, read }];
    hooks.index = 0;
    return (entry.type as (props: unknown) => ReactElement<Record<string, unknown>>)(entry.props);
  };
  expect(await refreshFeedback(sessionId)).toBe(false);
  expect((await settled(false)).props.title).toBe('Po could not load questions.');
  const stop = startFeedbackRuntime({ invokeServerMethod: invoke, onHubConnected: () => vi.fn() } as never);
  try {
    expect(await refreshFeedback(sessionId)).toBe(true);
    const shown = await settled(true);
    expect((shown.props.items as FeedbackQueueItem[]).map((item) => item.card.id)).toEqual([card.id]);
    expect((await settled(true, card.revision + 1)).props.title).toContain('This question changed');
    cards = cards.slice(0, 1);
    await refreshFeedback(sessionId);
    expect((await settled(true)).props.title).toBe('Already handled');
    for (const call of invoke.mock.calls) expect(call).toEqual([expect.objectContaining({ method: 'snapshot' })]);
  } finally {
    stop();
    feedbackActivity.drop(sessionId);
  }
});
