import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { type ReactNode, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import {
  chooseOption,
  draftAnswers,
  emptyDraft,
  nextUnanswered,
  type PromptQuestion,
  setCustom,
  setNotes,
} from '../_lib/questionnaireDraft';
import { AskUserQuestionToolMessage } from './AskUserQuestionToolMessage.native';
import { QuestionnaireView } from './QuestionnairePrompt.native';

const SINGLE: PromptQuestion[] = [
  {
    question: 'How would you like Po to keep you updated?',
    header: 'Updates',
    multiSelect: false,
    options: [
      {
        label: 'Quiet updates',
        description: 'Tell me when the work is ready.',
        preview: '**Quiet updates**\n\nPo keeps working. You see what finished, whenever you are ready.',
      },
      {
        label: 'Follow along',
        description: 'Show the work as it happens.',
        preview: '**Follow along**\n\nSee progress and decisions without having to ask.',
      },
    ],
  },
];
const MULTI: PromptQuestion[] = [
  {
    question: 'Which updates would you like to see?',
    header: 'Updates',
    multiSelect: true,
    options: [
      {
        label: 'Finished work',
        description: 'A short note when something is ready.',
        preview: '**Finished work**\n\nPo finished the change. The checks passed.',
      },
      { label: 'Decisions', description: 'Ask before making a choice for you.' },
      { label: 'Progress', description: 'A quiet view of the work in flight.' },
    ],
  },
  { ...SINGLE[0]!, question: 'How much detail feels right?', header: 'Detail' },
];

function Frame({ scheme, children }: { scheme: 'dark' | 'light'; children: ReactNode }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.phone}>{children}</View>
    </PoNativeProvider>
  );
}

function Target({
  scheme = 'dark',
  kind = 'single',
  folded = false,
}: {
  scheme?: 'dark' | 'light';
  kind?: 'single' | 'multi' | 'custom';
  folded?: boolean;
}) {
  const questions = kind === 'multi' ? MULTI : SINGLE;
  const [draft, setDraft] = useState(() =>
    kind === 'custom'
      ? setNotes(
          setCustom(emptyDraft(questions.length), 0, 'Keep replies short.\nAsk before publishing.'),
          0,
          'Quiet mornings are best.',
        )
      : kind === 'multi'
        ? chooseOption(emptyDraft(questions.length), 0, 'Finished work', true)
        : emptyDraft(questions.length),
  );
  const [current, setCurrent] = useState(0);
  const [previewIndex, setPreviewIndex] = useState(0);
  const [collapsed, setCollapsed] = useState(folded);
  const [outcome, setOutcome] = useState<string>();
  const show = (index: number) => {
    setCurrent(index);
    setPreviewIndex(0);
    setCollapsed(false);
  };
  return (
    <Frame scheme={scheme}>
      <View style={styles.screen}>
        <View style={styles.conversation}>
          <Text style={styles.heading}>Your session</Text>
          <Text style={styles.prose}>Po has a question before continuing. Whenever you are ready.</Text>
          <AskUserQuestionToolMessage
            {...toolMessagePropsFixture({ toolName: 'ask_user_question', args: { questions }, running: true }).props}
          />
        </View>
        {outcome ? (
          <Text style={styles.outcome} accessibilityLiveRegion="polite" testID="questionnaire-outcome">
            {outcome}
          </Text>
        ) : (
          <QuestionnaireView
            questions={questions}
            draft={draft}
            current={current}
            previewIndex={previewIndex}
            collapsed={collapsed}
            onDraft={(next, settles) => {
              setDraft(next);
              const pending = nextUnanswered(next, current);
              if (settles && pending >= 0 && pending !== current) show(pending);
            }}
            onCurrent={show}
            onPreview={setPreviewIndex}
            onCollapsed={setCollapsed}
            onSubmit={() => setOutcome(JSON.stringify(draftAnswers(questions, draft)))}
            onCancel={() => setOutcome('Question cancelled')}
          />
        )}
      </View>
    </Frame>
  );
}

function Cards({ scheme }: { scheme: 'dark' | 'light' }) {
  const props = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
    toolMessagePropsFixture({ toolName: 'ask_user_question', args: { questions: SINGLE }, ...overrides }).props;
  return (
    <Frame scheme={scheme}>
      <ScrollView style={styles.screen} contentContainerStyle={styles.cards}>
        <Text style={styles.heading}>Question outcomes</Text>
        <AskUserQuestionToolMessage
          {...props({
            result: { content: [], details: { answers: [{ question: SINGLE[0]!.question, answer: 'Quiet updates' }] } },
          })}
        />
        <AskUserQuestionToolMessage
          {...props({ result: { content: [], details: { answers: [], cancelled: true } } })}
        />
        <AskUserQuestionToolMessage
          {...props({
            result: {
              content: [],
              details: {
                answers: [],
                delivery: 'voice',
                voicePrompt: 'Po will ask you through Voice, whenever you are ready.',
              },
            },
          })}
        />
        <AskUserQuestionToolMessage {...props({ output: 'The question could not be delivered.', isError: true })} />
      </ScrollView>
    </Frame>
  );
}

const meta = {
  title: 'Ask user/Questionnaire (native)',
  component: Target,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = { render: () => <Target /> };
export const SingleLight = { render: () => <Target scheme="light" /> };
export const MultiDark = { render: () => <Target kind="multi" /> };
export const MultiLight = { render: () => <Target kind="multi" scheme="light" /> };
export const CustomDark = { render: () => <Target kind="custom" /> };
export const CustomLight = { render: () => <Target kind="custom" scheme="light" /> };
export const FoldedDark = { render: () => <Target kind="multi" folded /> };
export const FoldedLight = { render: () => <Target kind="multi" folded scheme="light" /> };
export const OutcomesDark = { render: () => <Cards scheme="dark" /> };
export const OutcomesLight = { render: () => <Cards scheme="light" /> };

const styles = StyleSheet.create((theme) => ({
  phone: { width: 402, height: 852, overflow: 'hidden' },
  screen: { flex: 1, backgroundColor: theme.colors.bg, paddingVertical: theme.spacing(5) },
  conversation: { flexGrow: 1, flexShrink: 0, gap: theme.spacing(3), padding: theme.spacing(4) },
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  prose: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeightRelaxed.lg,
    color: theme.colors.text,
  },
  outcome: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.text,
    padding: theme.spacing(4),
  },
  cards: { gap: theme.spacing(4), padding: theme.spacing(4) },
}));
