import { useT } from '@agimon-ai/po-core/native';
import type { ToolPromptRenderProps } from '@agimon-ai/po-core/native';
import {
  Button,
  ChevronDownIcon,
  ChevronUpIcon,
  fontOf,
  Markdown,
  SectionLabel,
  selectionTick,
  Textarea,
} from '@agimon-ai/po-native-components';
import type { ComponentRef } from 'react';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { encodeAnswerEnvelope } from '../../../../../../types/askUserWire';
import {
  chooseOption,
  draftAnswers,
  draftEntry,
  emptyDraft,
  isAnswered,
  isComplete,
  nextUnanswered,
  type PromptQuestion,
  type QuestionnaireDraft,
  readPromptQuestions,
  setCustom,
  setNotes,
} from '../_lib/questionnaireDraft';

export interface QuestionnaireViewProps {
  questions: readonly PromptQuestion[];
  draft: QuestionnaireDraft;
  current: number;
  previewIndex: number;
  /** Folded down to the step bar so the conversation above can be read; the draft stays. */
  collapsed: boolean;
  onDraft: (draft: QuestionnaireDraft, settles: boolean) => void;
  onCurrent: (index: number) => void;
  onPreview: (index: number) => void;
  onCollapsed: (collapsed: boolean) => void;
  onSubmit: () => void;
  onCancel: () => void;
  headingRef?: (node: ComponentRef<typeof Text> | null) => void;
  inline?: boolean;
  durable?: boolean;
  busy?: boolean;
  dismissLabel?: string;
  submitLabel?: string;
}

/** Pure presentation for the approved-target stories and the native prompt host. */
export function QuestionnaireView(props: QuestionnaireViewProps) {
  const {
    questions,
    draft,
    current,
    headingRef,
    previewIndex,
    collapsed,
    onDraft,
    onCurrent,
    onPreview,
    onCollapsed,
    onSubmit,
    onCancel,
    inline = false,
    durable = false,
    busy = false,
    dismissLabel,
    submitLabel,
  } = props;
  const t = useT();
  const question = questions[current];
  const entry = draftEntry(draft, current);
  const preview = question?.options[previewIndex]?.preview;
  // Previews stay open after a pick so the reader can compare them; Next moves on.
  const advances =
    question !== undefined && !question.multiSelect && !question.options.some((option) => option.preview);
  return (
    <View style={inline ? styles.inline : styles.frame} testID="questionnaire">
      {!durable || questions.length > 1 ? (
        <View style={styles.header}>
          <ScrollView
            horizontal
            style={styles.stepBar}
            contentContainerStyle={styles.steps}
            accessibilityLabel={t('userFeedback.ui.questions', 'Questions')}
          >
            {questions.map((step, index) => (
              <Button
                key={`${String(index)}:${step.question}`}
                size="card"
                variant={index === current ? 'secondary' : 'ghost'}
                aria-selected={index === current}
                accessibilityLabel={`${step.header || t('userFeedback.ui.questionNumber', 'Question {number}', { number: index + 1 })}, ${isAnswered(draftEntry(draft, index)) ? t('userFeedback.ui.answered', 'answered') : t('userFeedback.ui.notAnswered', 'not answered')}`}
                testID={`questionnaire-step-${String(index)}`}
                onPress={() => {
                  selectionTick();
                  onCurrent(index);
                }}
              >
                {`${isAnswered(draftEntry(draft, index)) ? '✓ ' : ''}${step.header || t('userFeedback.ui.questionNumber', 'Question {number}', { number: index + 1 })}`}
              </Button>
            ))}
          </ScrollView>
          {!durable ? (
            <Button
              variant="ghost"
              size="icon"
              accessibilityLabel={
                collapsed ? t('userFeedback.ui.expand', 'expand') : t('userFeedback.ui.collapse', 'collapse')
              }
              accessibilityState={{ expanded: !collapsed }}
              accessibilityHint={
                collapsed
                  ? t('userFeedback.ui.showAgain', 'show the questions again')
                  : t('userFeedback.ui.foldAway', 'fold away to read the conversation')
              }
              testID="questionnaire-collapse"
              onPress={() => onCollapsed(!collapsed)}
            >
              {collapsed ? <ChevronUpIcon size={16} color="dim" /> : <ChevronDownIcon size={16} color="dim" />}
            </Button>
          ) : null}
        </View>
      ) : null}
      {collapsed ? null : (
        <>
          <ScrollView
            // A new step mounts at its question, not wherever the last one was scrolled to.
            key={current}
            style={styles.body}
            contentContainerStyle={inline ? styles.stack : styles.content}
            keyboardShouldPersistTaps="handled"
          >
            {question ? (
              <>
                {!durable || questions.length > 1 || question.multiSelect ? (
                  <Text style={styles.meta}>
                    {t('userFeedback.ui.progress', 'Question {index} / {count}', {
                      index: current + 1,
                      count: questions.length,
                    })}
                    {question.multiSelect ? t('userFeedback.ui.chooseAny', ' · Choose any that fit') : ''}
                  </Text>
                ) : null}
                <Text
                  ref={headingRef}
                  accessible
                  accessibilityRole="header"
                  style={[styles.question, durable && styles.title]}
                  testID="questionnaire-question"
                >
                  {question.question}
                </Text>
                {durable && question.options.every((option) => !option.description && !option.preview) ? (
                  <View style={styles.choices}>
                    {question.options.map((option, index) => {
                      const chosen = entry.selected.includes(option.label);
                      return (
                        <Button
                          key={option.label}
                          size="card"
                          accessibilityState={{ selected: chosen }}
                          disabled={busy}
                          testID={'questionnaire-option-' + String(index)}
                          onPress={() =>
                            onDraft(chooseOption(draft, current, option.label, question.multiSelect), advances)
                          }
                        >
                          {chosen ? '✓ ' + option.label : option.label}
                        </Button>
                      );
                    })}
                  </View>
                ) : (
                  question.options.map((option, index) => {
                    const chosen = entry.custom === null && entry.selected.includes(option.label);
                    return (
                      <Pressable
                        key={`${String(index)}:${option.label}`}
                        accessibilityRole={question.multiSelect ? 'checkbox' : 'radio'}
                        disabled={busy}
                        aria-checked={chosen}
                        accessibilityLabel={option.label}
                        accessibilityHint={option.description}
                        testID={`questionnaire-option-${String(index)}`}
                        style={[styles.option, chosen && styles.chosen]}
                        onFocus={() => onPreview(index)}
                        onPress={() => {
                          selectionTick();
                          onPreview(index);
                          if (busy) return;
                          onDraft(chooseOption(draft, current, option.label, question.multiSelect), advances);
                        }}
                      >
                        <Text style={[styles.mark, chosen && styles.selectedInk]}>
                          {question.multiSelect ? (chosen ? '☑' : '☐') : chosen ? '●' : '○'}
                        </Text>
                        <View style={styles.optionText}>
                          <Text style={styles.label}>{option.label}</Text>
                          {option.description ? <Text style={styles.meta}>{option.description}</Text> : null}
                        </View>
                      </Pressable>
                    );
                  })
                )}
                {!durable ? (
                  <Button
                    variant={entry.custom === null ? 'ghost' : 'secondary'}
                    size="card"
                    testID="questionnaire-option-custom"
                    disabled={busy}
                    onPress={() => onDraft(setCustom(draft, current, entry.custom ?? ''), false)}
                  >
                    {t('userFeedback.ui.custom', 'Type something.')}
                  </Button>
                ) : null}
                {durable || entry.custom !== null ? (
                  <View style={styles.field}>
                    {!durable ? <SectionLabel>{t('userFeedback.ui.answer', 'Your answer')}</SectionLabel> : null}
                    <Textarea
                      autoFocus={!durable}
                      style={durable ? styles.input : undefined}
                      rows={durable ? 1 : 2}
                      accessibilityLabel={t('userFeedback.ui.answer', 'Your answer')}
                      testID="questionnaire-custom"
                      value={entry.custom ?? ''}
                      placeholder={
                        durable
                          ? t('userFeedback.ui.ownAnswer', 'Or write your own answer')
                          : t('userFeedback.ui.typeAnswer', 'type your answer…')
                      }
                      disabled={busy}
                      onChangeText={(value) => onDraft(setCustom(draft, current, value), false)}
                    />
                  </View>
                ) : null}
                {preview && entry.custom === null ? (
                  <View style={styles.preview} testID="questionnaire-preview">
                    <SectionLabel>{t('userFeedback.ui.preview', 'Preview')}</SectionLabel>
                    <Markdown text={preview} />
                  </View>
                ) : null}
                <View style={styles.field}>
                  {durable ? (
                    <Text style={styles.note}>{t('userFeedback.ui.notes', 'Notes (optional)')}</Text>
                  ) : (
                    <SectionLabel>{t('userFeedback.ui.noteLabel', 'Note (optional)')}</SectionLabel>
                  )}
                  <Textarea
                    style={durable ? styles.input : undefined}
                    rows={1}
                    accessibilityLabel={t('userFeedback.ui.noteLabel', 'Note (optional)')}
                    testID="questionnaire-notes"
                    value={entry.notes}
                    placeholder={
                      durable ? undefined : t('userFeedback.ui.notePlaceholder', 'anything the options do not cover')
                    }
                    disabled={busy}
                    onChangeText={(value) => onDraft(setNotes(draft, current, value), false)}
                  />
                </View>
              </>
            ) : (
              <Text style={styles.meta}>
                {t('userFeedback.ui.unreadable', 'the agent asked something this cockpit could not read')}
              </Text>
            )}
          </ScrollView>
          <View style={inline ? styles.stack : styles.actions}>
            {questions.length > 1 && !isComplete(draft) ? (
              <Button
                size="card"
                disabled={!isAnswered(entry) || busy}
                onPress={() => onDraft(draft, true)}
                testID="questionnaire-next"
              >
                {t('userFeedback.ui.next', 'Next question')}
              </Button>
            ) : null}
            {!inline ? (
              <Button size="card" disabled={busy} onPress={onCancel} testID="questionnaire-cancel">
                {dismissLabel ?? t('userFeedback.ui.cancel', 'cancel')}
              </Button>
            ) : null}
            <Button
              size="card"
              variant="primary"
              disabled={!isComplete(draft) || busy}
              onPress={onSubmit}
              testID="questionnaire-submit"
            >
              {submitLabel ?? t('userFeedback.ui.submit', 'submit answers')}
            </Button>
          </View>
        </>
      )}
    </View>
  );
}

interface SavedQuestionnaire {
  draft: QuestionnaireDraft;
  current: number;
}

// ponytail: in memory only, so a draft survives leaving the session but not the app being killed, and
// answered dialogs are never pruned (a few small objects per app run). Persist to storage if that matters.
const savedDrafts = new Map<string, SavedQuestionnaire>();

function Questionnaire({
  draftKey,
  questions,
  answer,
  cancel,
}: {
  draftKey: string;
  questions: readonly PromptQuestion[];
  answer: ToolPromptRenderProps['answer'];
  cancel: ToolPromptRenderProps['cancel'];
}) {
  const saved = savedDrafts.get(draftKey);
  const [draft, setDraft] = useState(() => saved?.draft ?? emptyDraft(questions.length));
  const [current, setCurrent] = useState(saved?.current ?? 0);
  const [previewIndex, setPreviewIndex] = useState(0);
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    savedDrafts.set(draftKey, { draft, current });
  }, [draftKey, draft, current]);
  const show = (index: number) => {
    setCurrent(index);
    setPreviewIndex(0);
    setCollapsed(false);
  };
  return (
    <QuestionnaireView
      questions={questions}
      draft={draft}
      current={current}
      previewIndex={previewIndex}
      collapsed={collapsed}
      onDraft={(next, settles) => {
        setDraft(next);
        if (!settles) return;
        const pending = nextUnanswered(next, current);
        if (pending >= 0 && pending !== current) show(pending);
      }}
      onCurrent={show}
      onPreview={setPreviewIndex}
      onCollapsed={setCollapsed}
      onSubmit={() => {
        if (isComplete(draft)) answer(encodeAnswerEnvelope(draftAnswers(questions, draft)));
      }}
      onCancel={cancel}
    />
  );
}

/** The dialog identity owns the draft, so another session or request cannot inherit its answers. */
export function QuestionnairePrompt({ args, sessionId, dialog, answer, cancel }: ToolPromptRenderProps) {
  const questions = useMemo(() => readPromptQuestions(args), [args]);
  const draftKey = `${sessionId}:${dialog.id}:${String(questions.length)}`;
  return <Questionnaire key={draftKey} draftKey={draftKey} questions={questions} answer={answer} cancel={cancel} />;
}

const styles = StyleSheet.create((theme) => ({
  inline: {
    gap: theme.spacing(2),
    padding: theme.spacing(4),
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  stack: { gap: theme.spacing(2) },
  input: { minHeight: 44 },
  title: { fontSize: theme.fontSize.lg, lineHeight: theme.lineHeightRelaxed.lg, fontWeight: theme.fontWeight.semibold },
  note: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.lg,
    color: theme.colors.dim,
  },
  // The host dock caps the height and its shared prompt frame paints the surface and edge.
  frame: { flexShrink: 1 },
  header: { flexDirection: 'row', alignItems: 'center', paddingRight: theme.spacing(3) },
  choices: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
  stepBar: { flex: 1 },
  steps: { gap: theme.spacing(2), padding: theme.spacing(3) },
  body: { flexShrink: 1 },
  content: { gap: theme.spacing(2), paddingHorizontal: theme.spacing(3), paddingBottom: theme.spacing(3) },
  question: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.hi,
  },
  meta: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.dim,
  },
  option: {
    flexDirection: 'row',
    gap: theme.spacing(3),
    minHeight: 44,
    padding: theme.spacing(3),
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    borderRadius: theme.borderRadius.md,
  },
  chosen: { borderColor: theme.colors['edge-magenta'], backgroundColor: theme.colors['tint-magenta'] },
  mark: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.lg, color: theme.colors.dim },
  selectedInk: { color: theme.colors.magenta },
  optionText: { flex: 1, gap: theme.spacing(1) },
  label: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.text,
  },
  field: { gap: theme.spacing(2) },
  preview: {
    gap: theme.spacing(2),
    paddingLeft: theme.spacing(3),
    borderLeftWidth: 2,
    borderColor: theme.colors['edge-magenta'],
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'flex-end',
    gap: theme.spacing(2),
    padding: theme.spacing(3),
    borderTopWidth: 1,
    borderColor: theme.colors['border-soft'],
  },
}));
