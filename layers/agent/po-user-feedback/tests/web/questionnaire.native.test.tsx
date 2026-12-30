import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { isValidElement, type ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({ values: [] as unknown[], setState: vi.fn(), tick: vi.fn() }));
vi.mock('@agimon-ai/po-core/native', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-core/native')>();
  return { ...actual, useT: () => actual.t };
});
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useCallback: (callback: unknown) => callback,
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
  useMemo: (factory: () => unknown) => factory(),
  useEffect: (effect: () => void) => effect(),
  useState: (initial: unknown) => [
    hooks.values.shift() ?? (typeof initial === 'function' ? (initial as () => unknown)() : initial),
    hooks.setState,
  ],
}));
vi.mock('react-native', () => ({ Pressable: 'Pressable', ScrollView: 'ScrollView', Text: 'Text', View: 'View' }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () => ({
  Button: 'Button',
  ChevronDownIcon: 'ChevronDownIcon',
  ChevronUpIcon: 'ChevronUpIcon',
  fontOf: () => '',
  Markdown: 'Markdown',
  SectionLabel: 'SectionLabel',
  selectionTick: hooks.tick,
  Textarea: 'Textarea',
  MessageItem: 'MessageItem',
  MessageItemBody: 'MessageItemBody',
  MessageItemHeader: 'MessageItemHeader',
  MessageItemStatus: 'MessageItemStatus',
  toolTone: () => 'tool-tone',
}));

import { AskUserQuestionToolMessage } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/AskUserQuestionToolMessage.native';
import {
  QuestionnairePrompt,
  QuestionnaireView,
  type QuestionnaireViewProps,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_components/QuestionnairePrompt.native';
import {
  chooseOption,
  emptyDraft,
  type PromptQuestion,
  type QuestionnaireDraft,
  readPromptQuestions,
  setCustom,
  setNotes,
} from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/questionnaireDraft';
import renderer from '../../src/extensions/workspaces/sessions/(frontend)/tool/askUserQuestion.native';
import { decodeAnswerEnvelope } from '../../src/types/askUserWire';

const args = {
  questions: [
    { question: 'Choose updates?', multiSelect: true, options: [{ label: 'Ready' }, { label: 'Progress' }] },
    { question: 'How much detail?', options: [{ label: 'Short' }] },
  ],
};
const dialog = {
  id: 'request-1',
  method: 'select' as const,
  title: 'Choose updates?',
  options: ['Ready', 'Progress'],
  message: '',
  placeholder: '',
  prefill: '',
};
const props = () => ({
  ...toolMessagePropsFixture({ toolName: 'ask_user_question', args, sessionId: 'session-1' }).props,
  dialog,
  answer: vi.fn(),
  cancel: vi.fn(),
});

// This checks the controller's callbacks and React identity, not native rendering or hook scheduling.
function view(input: ReturnType<typeof props> = props()): QuestionnaireViewProps {
  const element = QuestionnairePrompt(input);
  const Controller = element.type as (input: typeof element.props) => ReactElement<QuestionnaireViewProps>;
  return Controller(element.props).props;
}

beforeEach(() => {
  hooks.values = [];
  hooks.setState.mockClear();
  hooks.tick.mockClear();
});

describe('native questionnaire controller', () => {
  it('claims only matching select requests with readable questions', () => {
    expect(renderer.prompt?.claims?.(dialog, args)).toBe(true);
    expect(renderer.prompt?.claims?.({ ...dialog, title: 'Another question' }, args)).toBe(false);
    expect(renderer.prompt?.claims?.({ ...dialog, method: 'input' }, args)).toBe(false);
    for (const unreadable of [{}, { questions: [] }, { questions: 'invalid' }, { questions: [{}] }]) {
      expect(renderer.prompt?.claims?.(dialog, unreadable)).toBe(false);
    }
  });

  it('keys drafts to their originating session and request', () => {
    const input = props();
    const first = QuestionnairePrompt(input).key;
    expect(QuestionnairePrompt({ ...input }).key).toBe(first);
    expect(QuestionnairePrompt({ ...input, sessionId: 'session-2' }).key).not.toBe(first);
    expect(QuestionnairePrompt({ ...input, dialog: { ...dialog, id: 'request-2' } }).key).not.toBe(first);
  });

  it('sends one answer envelope with multi-select, custom text and notes', () => {
    const input = props();
    let draft = chooseOption(chooseOption(emptyDraft(2), 0, 'Ready', true), 0, 'Progress', true);
    draft = setNotes(setCustom(draft, 1, 'Keep it brief.'), 1, '  Before publishing.  ');
    hooks.values = [draft, 1, 0];
    view(input).onSubmit();
    expect(input.answer).toHaveBeenCalledTimes(1);
    expect(decodeAnswerEnvelope(input.answer.mock.calls[0]![0])).toEqual({
      kind: 'envelope',
      payload: {
        answers: [
          {
            questionIndex: 0,
            question: 'Choose updates?',
            kind: 'multi',
            answer: null,
            selected: ['Ready', 'Progress'],
          },
          {
            questionIndex: 1,
            question: 'How much detail?',
            kind: 'custom',
            answer: 'Keep it brief.',
            notes: 'Before publishing.',
          },
        ],
      },
    });
  });

  it('does not submit incomplete or empty questionnaires', () => {
    const input = props();
    hooks.values = [emptyDraft(2), 0, 0];
    view(input).onSubmit();
    hooks.values = [emptyDraft(0), 0, 0];
    view({ ...input, args: {} }).onSubmit();
    expect(input.answer).not.toHaveBeenCalled();
  });

  it('cancels without answering or changing the draft', () => {
    const input = props();
    hooks.values = [emptyDraft(2), 0, 0];
    view(input).onCancel();
    expect(input.cancel).toHaveBeenCalledTimes(1);
    expect(input.answer).not.toHaveBeenCalled();
    expect(hooks.setState).not.toHaveBeenCalled();
  });

  it('advances only after settling and resets the next question preview', () => {
    const questions = readPromptQuestions(args);
    const draft = chooseOption(emptyDraft(questions.length), 0, 'Ready', true);
    hooks.values = [emptyDraft(2), 0, 1];
    view().onDraft(draft, false);
    expect(hooks.setState.mock.calls).toEqual([[draft]]);
    hooks.setState.mockClear();
    hooks.values = [emptyDraft(2), 0, 1];
    view().onDraft(draft, true);
    expect(hooks.setState.mock.calls).toEqual([[draft], [1], [0], [false]]);
  });

  it('keeps the draft while folded and opens again when a step is picked', () => {
    hooks.values = [emptyDraft(2), 0, 0, true];
    const folded = view();
    expect(folded.collapsed).toBe(true);
    folded.onCollapsed(false);
    expect(hooks.setState).toHaveBeenLastCalledWith(false);
    hooks.setState.mockClear();
    folded.onCurrent(1);
    expect(hooks.setState.mock.calls).toEqual([[1], [0], [false]]);
  });

  it('restores the draft and step after the prompt is left and opened again', () => {
    const input = { ...props(), dialog: { ...dialog, id: 'request-restore' } };
    const draft = chooseOption(emptyDraft(2), 0, 'Ready', true);
    hooks.values = [draft, 1, 0];
    view(input);
    const reopened = view(input);
    expect(reopened.draft).toBe(draft);
    expect(reopened.current).toBe(1);
    expect(view({ ...input, dialog: { ...dialog, id: 'request-other' } }).draft).toEqual(emptyDraft(2));
  });
});

// The components below are called as plain functions over string-mocked RN
// primitives, so these checks read the element tree and invoke its handlers.
// They do not prove layout, styling, focus, or anything a device renders.
type Node = ReactElement<Record<string, unknown> & { children?: unknown }>;

function nodes(tree: unknown): Node[] {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!isValidElement(tree)) return [];
  const node = tree as Node;
  return [node, ...nodes(node.props.children)];
}

function text(tree: unknown): string {
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree);
  if (Array.isArray(tree)) return tree.map(text).join('');
  return isValidElement(tree) ? text((tree as Node).props.children) : '';
}

function byId(tree: unknown, testID: string): Node {
  const found = nodes(tree).find((node) => node.props.testID === testID);
  if (!found) throw new Error(`no element with testID ${testID}`);
  return found;
}

function call(node: Node, handler: string, ...input: unknown[]): void {
  (node.props[handler] as (...values: unknown[]) => void)(...input);
}

const rich = readPromptQuestions({
  questions: [
    {
      question: 'Choose updates?',
      header: 'Updates',
      multiSelect: true,
      options: [{ label: 'Ready', description: 'When work is done' }, { label: 'Progress' }],
    },
    { question: 'How much detail?', options: [{ label: 'Short', preview: '**Short** summary' }, { label: 'Long' }] },
  ],
});

function present(
  draft: QuestionnaireDraft,
  current: number = 0,
  previewIndex: number = 0,
  questions: readonly PromptQuestion[] = rich,
  collapsed: boolean = false,
) {
  const handlers = {
    onDraft: vi.fn(),
    onCurrent: vi.fn(),
    onPreview: vi.fn(),
    onCollapsed: vi.fn(),
    onSubmit: vi.fn(),
    onCancel: vi.fn(),
  };
  const tree = QuestionnaireView({ questions, draft, current, previewIndex, collapsed, ...handlers });
  return { tree, ...handlers };
}

describe('native questionnaire presentation', () => {
  it('labels steps and multi-select options with their answered and checked state', () => {
    const draft = chooseOption(emptyDraft(2), 0, 'Ready', true);
    const { tree } = present(draft);
    const [first, second] = [byId(tree, 'questionnaire-step-0'), byId(tree, 'questionnaire-step-1')];
    expect(first.props).toMatchObject({
      variant: 'secondary',
      'aria-selected': true,
      accessibilityLabel: 'Updates, answered',
      children: '✓ Updates',
    });
    expect(second.props).toMatchObject({
      variant: 'ghost',
      'aria-selected': false,
      accessibilityLabel: 'Question 2, not answered',
      children: 'Question 2',
    });
    expect(text(tree)).toContain('Question 1 / 2 · Choose any that fit');
    expect(text(byId(tree, 'questionnaire-question'))).toBe('Choose updates?');
    const [ready, progress] = [byId(tree, 'questionnaire-option-0'), byId(tree, 'questionnaire-option-1')];
    expect(ready.props).toMatchObject({
      accessibilityRole: 'checkbox',
      'aria-checked': true,
      accessibilityLabel: 'Ready',
      accessibilityHint: 'When work is done',
    });
    expect(text(ready)).toBe('☑ReadyWhen work is done');
    expect(progress.props).toMatchObject({ 'aria-checked': false, accessibilityHint: '' });
    expect(text(progress)).toBe('☐Progress');
    expect(nodes(tree).some((node) => node.props.testID === 'questionnaire-preview')).toBe(false);
    expect(byId(tree, 'questionnaire-next').props.disabled).toBe(false);
    expect(byId(tree, 'questionnaire-submit').props.disabled).toBe(true);
  });

  it('shows the focused single-select preview until a custom answer replaces the options', () => {
    const chosen = present(chooseOption(emptyDraft(2), 1, 'Short', false), 1, 0).tree;
    expect(text(chosen)).toContain('Question 2 / 2');
    expect(text(chosen)).not.toContain('Choose any that fit');
    expect(byId(chosen, 'questionnaire-option-0').props).toMatchObject({
      accessibilityRole: 'radio',
      'aria-checked': true,
    });
    expect(text(byId(chosen, 'questionnaire-option-0'))).toBe('●Short');
    expect(text(byId(chosen, 'questionnaire-option-1'))).toBe('○Long');
    expect(nodes(byId(chosen, 'questionnaire-preview')).find((node) => node.type === 'Markdown')?.props.text).toBe(
      '**Short** summary',
    );
    expect(nodes(chosen).some((node) => node.props.testID === 'questionnaire-custom')).toBe(false);
    expect(nodes(present(emptyDraft(2), 1, 1).tree).some((node) => node.props.testID === 'questionnaire-preview')).toBe(
      false,
    );

    const typed = present(setCustom(emptyDraft(2), 1, 'Keep it brief.'), 1, 0).tree;
    expect(byId(typed, 'questionnaire-option-custom').props.variant).toBe('secondary');
    expect(byId(typed, 'questionnaire-custom').props).toMatchObject({
      accessibilityLabel: 'Your answer',
      value: 'Keep it brief.',
    });
    expect(byId(typed, 'questionnaire-option-0').props['aria-checked']).toBe(false);
    expect(nodes(typed).some((node) => node.props.testID === 'questionnaire-preview')).toBe(false);
  });

  it('reports step, option, custom and notes interactions through its callbacks', () => {
    const draft = emptyDraft(2);
    const multi = present(draft);
    call(byId(multi.tree, 'questionnaire-step-1'), 'onPress');
    expect(multi.onCurrent).toHaveBeenCalledWith(1);
    call(byId(multi.tree, 'questionnaire-option-1'), 'onFocus');
    expect(multi.onPreview).toHaveBeenCalledWith(1);
    call(byId(multi.tree, 'questionnaire-option-0'), 'onPress');
    expect(multi.onDraft).toHaveBeenLastCalledWith(chooseOption(draft, 0, 'Ready', true), false);
    expect(hooks.tick).toHaveBeenCalledTimes(2);

    const single = present(draft, 1);
    call(byId(single.tree, 'questionnaire-option-1'), 'onPress');
    expect(single.onPreview).toHaveBeenCalledWith(1);
    // Previews stay open after a pick so the reader can compare them.
    expect(single.onDraft).toHaveBeenLastCalledWith(chooseOption(draft, 1, 'Long', false), false);
    const plain = present(draft, 1, 0, readPromptQuestions(args));
    call(byId(plain.tree, 'questionnaire-option-0'), 'onPress');
    expect(plain.onDraft).toHaveBeenLastCalledWith(chooseOption(draft, 1, 'Short', false), true);
    call(byId(single.tree, 'questionnaire-option-custom'), 'onPress');
    expect(single.onDraft).toHaveBeenLastCalledWith(setCustom(draft, 1, ''), false);
    call(byId(single.tree, 'questionnaire-notes'), 'onChangeText', 'Before publishing.');
    expect(single.onDraft).toHaveBeenLastCalledWith(setNotes(draft, 1, 'Before publishing.'), false);

    const typedDraft = setCustom(draft, 1, 'Keep');
    const typed = present(typedDraft, 1);
    call(byId(typed.tree, 'questionnaire-option-custom'), 'onPress');
    expect(typed.onDraft).toHaveBeenLastCalledWith(typedDraft, false);
    call(byId(typed.tree, 'questionnaire-custom'), 'onChangeText', 'Keep it brief.');
    expect(typed.onDraft).toHaveBeenLastCalledWith(setCustom(typedDraft, 1, 'Keep it brief.'), false);

    const answered = chooseOption(draft, 0, 'Ready', true);
    const next = present(answered);
    call(byId(next.tree, 'questionnaire-next'), 'onPress');
    expect(next.onDraft).toHaveBeenLastCalledWith(answered, true);
    expect(byId(next.tree, 'questionnaire-cancel').props.onPress).toBe(next.onCancel);
    expect(byId(next.tree, 'questionnaire-submit').props.onPress).toBe(next.onSubmit);
  });

  it('enables submit and drops next once every question is answered', () => {
    const complete = chooseOption(chooseOption(emptyDraft(2), 0, 'Ready', true), 1, 'Short', false);
    const { tree } = present(complete, 1);
    expect(byId(tree, 'questionnaire-submit').props.disabled).toBe(false);
    expect(nodes(tree).some((node) => node.props.testID === 'questionnaire-next')).toBe(false);
    const lone = present(emptyDraft(1), 0, 0, rich.slice(0, 1)).tree;
    expect(nodes(lone).some((node) => node.props.testID === 'questionnaire-next')).toBe(false);
  });

  it('starts each step at the top of its question', () => {
    const body = (current: number) =>
      nodes(present(emptyDraft(2), current).tree).find((node) => node.type === 'ScrollView' && !node.props.horizontal);
    expect(body(0)?.key).not.toBe(body(1)?.key);
  });

  it('falls back to a plain notice when no question can be read', () => {
    const { tree } = present(emptyDraft(0), 0, 0, []);
    expect(text(tree)).toContain('the agent asked something this cockpit could not read');
    expect(nodes(tree).some((node) => node.props.testID === 'questionnaire-question')).toBe(false);
    expect(nodes(tree).some((node) => node.props.testID === 'questionnaire-next')).toBe(false);
    expect(byId(tree, 'questionnaire-submit').props.disabled).toBe(true);
  });

  it('folds down to the step bar and offers to open again', () => {
    const open = present(emptyDraft(2));
    expect(byId(open.tree, 'questionnaire-collapse').props).toMatchObject({
      accessibilityLabel: 'collapse',
      accessibilityState: { expanded: true },
    });
    call(byId(open.tree, 'questionnaire-collapse'), 'onPress');
    expect(open.onCollapsed).toHaveBeenCalledWith(true);

    const folded = present(emptyDraft(2), 0, 0, rich, true);
    const collapse = byId(folded.tree, 'questionnaire-collapse');
    expect(collapse.props).toMatchObject({ accessibilityLabel: 'expand', accessibilityState: { expanded: false } });
    expect((collapse.props.children as Node).type).toBe('ChevronUpIcon');
    call(collapse, 'onPress');
    expect(folded.onCollapsed).toHaveBeenCalledWith(false);
    expect(byId(folded.tree, 'questionnaire-step-1').props.accessibilityLabel).toBe('Question 2, not answered');
    for (const hidden of [
      'questionnaire-question',
      'questionnaire-notes',
      'questionnaire-submit',
      'questionnaire-cancel',
    ]) {
      expect(nodes(folded.tree).some((node) => node.props.testID === hidden)).toBe(false);
    }
  });
});

describe('native ask_user_question message', () => {
  function message(options: {
    result?: unknown;
    output?: string;
    running?: boolean;
    isError?: boolean;
    args?: object;
  }) {
    const { result, args: callArgs = args, ...rest } = options;
    const fixture = toolMessagePropsFixture({
      toolName: 'ask_user_question',
      args: { ...callArgs },
      ...rest,
      ...(result === undefined ? {} : { result: { content: [], details: result } }),
    });
    const tree = AskUserQuestionToolMessage(fixture.props);
    const status = nodes(tree).find((node) => node.type === 'MessageItemStatus');
    return { tree, status: status && { tone: status.props.tone, text: text(status) } };
  }

  it('summarises the call in its header', () => {
    const plain = message({ running: true }).tree;
    expect(plain.props.tone).toBe('tool-tone');
    expect(text(nodes(plain).find((node) => node.type === 'MessageItemHeader'))).toBe('2 questions');
    const headed = message({ running: true, args: { questions: [{ question: 'Q', header: 'Updates' }] } }).tree;
    expect(text(nodes(headed).find((node) => node.type === 'MessageItemHeader'))).toBe('1 question (Updates)');
  });

  it.each([
    ['running without assuming an open questionnaire', { running: true }, { tone: 'running', text: 'running' }],
    ['cancelled', { result: { answers: [], cancelled: true } }, { tone: 'running', text: 'cancelled' }],
    ['submitted without answers', { result: { answers: [] } }, { tone: 'ok', text: 'submitted' }],
    ['succeeded without text', {}, { tone: 'ok', text: 'submitted' }],
    ['failed without text', { isError: true }, { tone: 'error', text: 'failed' }],
  ])('shows a %s status', (_label, options, status) => {
    expect(message(options).status).toEqual(status);
  });

  it('lists submitted answers, joining multi-select choices', () => {
    const { tree, status } = message({
      result: {
        answers: [
          { question: 'Choose updates?', kind: 'multi', selected: ['Ready', 'Progress'] },
          { question: 'How much detail?', kind: 'custom', answer: 'Keep it brief.' },
        ],
      },
    });
    expect(status).toBeUndefined();
    expect(text(tree)).toContain('✓ Choose updates?: Ready, Progress');
    expect(text(tree)).toContain('✓ How much detail?: Keep it brief.');
  });

  it('shows the voice prompt and raw output, announcing only failures', () => {
    expect(text(message({ result: { answers: [], delivery: 'voice', voicePrompt: 'Ask by voice' } }).tree)).toContain(
      'Ask by voice',
    );
    const failed = nodes(message({ output: 'Boom', isError: true }).tree).find(
      (node) => node.type === 'Text' && text(node) === 'Boom',
    );
    expect(failed?.props.accessibilityRole).toBe('alert');
    const plain = nodes(message({ output: 'Done' }).tree).find((node) => node.type === 'Text' && text(node) === 'Done');
    expect(plain?.props.accessibilityRole).toBeUndefined();
  });
});

it('localizes native question controls and accessibility labels, not option values', async () => {
  const { registerLocaleCatalog, setLocale, resetLocaleForTests } = await import('@agimon-ai/po-core/native');
  registerLocaleCatalog('zh-CN', {
    'userFeedback.ui.submit': '提交回答',
    'userFeedback.ui.questionNumber': '问题 {number}',
    'userFeedback.ui.notAnswered': '未回答',
  });
  setLocale('zh-CN');
  try {
    const { tree, onDraft } = present(emptyDraft(2));
    expect(text(byId(tree, 'questionnaire-submit'))).toBe('提交回答');
    expect(byId(tree, 'questionnaire-step-1').props.accessibilityLabel).toBe('问题 2, 未回答');
    expect(byId(tree, 'questionnaire-option-0').props.accessibilityLabel).toBe('Ready');
    (byId(tree, 'questionnaire-option-0').props.onPress as () => void)();
    expect(onDraft.mock.calls[0]?.[0][0].selected).toEqual(['Ready']);
  } finally {
    resetLocaleForTests();
  }
});
