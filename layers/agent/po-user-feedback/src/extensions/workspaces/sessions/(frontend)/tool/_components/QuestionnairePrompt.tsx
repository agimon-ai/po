import { t, useT } from '@agimon-ai/po-core/web';
import { sessionApiPath, type ToolPromptRenderProps } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  ChevronDownIcon,
  ChevronUpIcon,
  Kbd,
  Markdown,
  OptionLabel,
  OptionRow,
  SectionLabel,
  Separator,
  Textarea,
} from '@agimon-ai/po-web-components';
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { encodeAnswerEnvelope } from '../../../../../../types/askUserWire';
import type { QuestionAnswer } from '../../../../../../types/questionnaire';
import type { FeedbackQueueItem } from '../../_components/FeedbackQueue.types';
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

/** Local images stay on their owning session's guarded workspace-file or artifact route. */
async function loadPreviewImage(sessionId: string | null, path: string) {
  if (sessionId === null) throw new Error(t('userFeedback.ui.sessionUnavailable', 'The session is unavailable.'));
  const artifact = /^@?artifact:(.*)$/su.exec(path)?.[1];
  const route = artifact === undefined ? 'file' : 'plugins/artifacts/content';
  const response = await browserTransport.fetch(
    `${sessionApiPath(sessionId)}/${route}?path=${encodeURIComponent(artifact ?? path)}`,
    { cache: 'no-store' },
  );
  if (!response.ok)
    throw new Error(
      t('userFeedback.ui.imageFailure', 'Image could not be loaded ({status}).', { status: response.status }),
    );
  const url = URL.createObjectURL(await response.blob());
  return { url, dispose: () => URL.revokeObjectURL(url) };
}

/** The step bar: which questions are answered, which one is open, and a click back to any of them. */
function StepBar({
  questions,
  draft,
  current,
  onPick,
}: {
  questions: readonly PromptQuestion[];
  draft: QuestionnaireDraft;
  current: number;
  onPick: (index: number) => void;
}) {
  const t = useT();
  return (
    <div data-testid="questionnaire-steps" className="flex min-w-0 flex-wrap items-center gap-1.5">
      {questions.map((question, index) => {
        const answered = isAnswered(draftEntry(draft, index));
        const active = index === current;
        return (
          <Button
            key={question.question}
            variant="ghost"
            size="xs"
            data-testid={`questionnaire-step-${String(index)}`}
            data-step-state={active ? 'current' : answered ? 'answered' : 'pending'}
            onClick={() => onPick(index)}
            className={`gap-1.5 rounded-full px-2.5 py-0.5 text-base font-medium ${
              active
                ? 'bg-po-selected font-semibold text-po-on-selected'
                : answered
                  ? 'text-po-green hover:bg-po-panel'
                  : 'text-po-faint hover:bg-po-panel'
            }`}
          >
            <span aria-hidden>{answered ? '✓' : '○'}</span>
            {question.header || t('userFeedback.ui.questionNumber', 'Question {number}', { number: index + 1 })}
          </Button>
        );
      })}
    </div>
  );
}

/**
 * The frame's shortcuts stop at a text field: while the caret is in one the
 * arrows and Enter belong to the field, so they are kept from bubbling. Enter
 * commits the field the way the terminal editor does, Shift+Enter writes a
 * newline, and Escape and Cmd/Ctrl+Enter still reach the frame.
 */
function fieldKeys(commit: () => void) {
  return (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Escape') return;
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) return;
    event.stopPropagation();
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    commit();
  };
}

/** One question's options, its typed-answer row, and the preview of whatever is focused. */
function QuestionBody({
  durable,
  question,
  index,
  draft,
  cursor,
  onCursor,
  onDraft,
  onCommit,
  loadImage,
}: {
  durable: boolean;
  question: PromptQuestion;
  index: number;
  draft: QuestionnaireDraft;
  cursor: number;
  onCursor: (cursor: number) => void;
  loadImage: (path: string) => ReturnType<typeof loadPreviewImage>;
  /** `settles` is true only for an edit that finishes the question, which is what may move on. */
  onDraft: (draft: QuestionnaireDraft, settles: boolean) => void;
  /** Enter in a text field: hands the keyboard back to the frame, settling the question or not. */
  onCommit: (settles: boolean) => void;
}) {
  const t = useT();
  const entry = draftEntry(draft, index);
  const typing = entry.custom !== null;
  const option = question.options[cursor];
  const preview = typing ? undefined : option?.preview;
  const hasPreviews = question.options.some((item) => item.preview);
  return (
    <div className={durable ? '@container flex min-w-0 flex-col gap-3' : '@container flex min-w-0 flex-col gap-2'}>
      <p
        data-testid="questionnaire-question"
        className={
          durable
            ? 'break-words text-base font-semibold leading-relaxed text-po-hi'
            : 'break-words text-base leading-relaxed text-po-hi'
        }
      >
        {question.question}
      </p>
      {hasPreviews ? (
        <p className="text-sm text-po-dim">
          {t('userFeedback.ui.previewHelp', 'Choose a concept to see its preview. Nothing is sent until you submit.')}
        </p>
      ) : null}
      {/* Container, not viewport: the card also renders in the narrow side panel. */}
      <div className={hasPreviews ? 'grid min-w-0 gap-4 @xl:grid-cols-3' : 'min-w-0'}>
        <div className="flex min-w-0 flex-col gap-3">
          {durable && question.options.every((option) => !option.description && !option.preview) ? (
            <div className="flex flex-wrap gap-2">
              {question.options.map((option, optionIndex) => {
                const chosen = entry.selected.includes(option.label);
                return (
                  <Button
                    key={option.label}
                    type="button"
                    aria-pressed={chosen}
                    className="min-h-11 gap-2 whitespace-normal aria-pressed:border-po-green aria-pressed:text-po-hi"
                    data-question-choice
                    data-testid={'questionnaire-option-' + String(optionIndex)}
                    onClick={() =>
                      onDraft(chooseOption(draft, index, option.label, question.multiSelect), !question.multiSelect)
                    }
                  >
                    {chosen ? (
                      <span aria-hidden className="text-po-green">
                        ✓
                      </span>
                    ) : null}
                    {option.label}
                  </Button>
                );
              })}
            </div>
          ) : (
            <div
              aria-multiselectable={question.multiSelect}
              role="listbox"
              aria-label={t('userFeedback.ui.options', 'options')}
              className={durable ? 'flex min-w-0 flex-col gap-2' : 'flex min-w-0 flex-col'}
            >
              {question.options.map((option, optionIndex) => {
                const chosen = entry.selected.includes(option.label);
                return (
                  <OptionRow
                    key={option.label}
                    // The durable card moves real focus, so its tint marks the choice rather than a cursor.
                    active={durable ? chosen : optionIndex === cursor && !typing}
                    data-testid={`questionnaire-option-${String(optionIndex)}`}
                    aria-selected={chosen}
                    data-question-choice
                    data-chosen={chosen}
                    onFocus={() => onCursor(optionIndex)}
                    onClick={() => {
                      onCursor(optionIndex);
                      onDraft(chooseOption(draft, index, option.label, question.multiSelect), !question.multiSelect);
                    }}
                    className="min-h-11 min-w-0 items-start gap-2.5 rounded-md px-2.5 py-1.5 whitespace-normal focus-visible:ring-2 focus-visible:ring-po-green"
                  >
                    <span className={`mt-[2px] shrink-0 text-sm ${chosen ? 'text-po-green' : 'text-po-faint'}`}>
                      {/* no-untranslated-jsx: ignore - checkbox glyphs, not copy */}
                      {question.multiSelect ? (chosen ? '[x]' : '[ ]') : chosen ? '●' : '○'}
                    </span>
                    <OptionLabel className="min-w-0 flex flex-col gap-0.5 text-left">
                      <span
                        className={`break-words text-base font-medium ${chosen ? 'font-semibold text-po-hi' : 'text-po-text'}`}
                      >
                        {option.label}
                      </span>
                      {option.description ? (
                        <span className="break-words text-sm leading-relaxed whitespace-normal text-po-dim">
                          {option.description}
                        </span>
                      ) : null}
                    </OptionLabel>
                  </OptionRow>
                );
              })}

              {!durable ? (
                <OptionRow
                  active={typing}
                  data-testid="questionnaire-option-custom"
                  onClick={() => onDraft(setCustom(draft, index, entry.custom ?? ''), false)}
                  className="min-w-0 items-center gap-2.5 rounded-md px-2.5 py-1.5 whitespace-normal"
                >
                  <span className="shrink-0 text-sm text-po-faint">✎</span>
                  <OptionLabel className="min-w-0 whitespace-normal text-po-text">
                    {t('userFeedback.ui.custom', 'Type something.')}
                  </OptionLabel>
                </OptionRow>
              ) : null}
            </div>
          )}

          {durable || typing ? (
            <div className="flex flex-col gap-1">
              {!durable ? <SectionLabel>{t('userFeedback.ui.yourAnswer', 'your answer')}</SectionLabel> : null}
              <Textarea
                data-testid="questionnaire-custom"
                autoFocus={!durable}
                aria-label={t('userFeedback.ui.answer', 'Your answer')}
                className={durable ? 'min-h-11 rounded-lg bg-po-panel px-3 py-2' : 'min-h-11'}
                rows={durable ? 1 : 2}
                value={entry.custom ?? ''}
                placeholder={
                  durable
                    ? t('userFeedback.ui.ownAnswer', 'Or write your own answer')
                    : t('userFeedback.ui.typeAnswer', 'type your answer…')
                }
                onChange={(event) => onDraft(setCustom(draft, index, event.target.value), false)}
                onKeyDown={fieldKeys(() => onCommit(true))}
              />
            </div>
          ) : null}

          <div className="flex flex-col gap-1">
            {durable ? (
              <span className="text-sm text-po-dim">{t('userFeedback.ui.notes', 'Notes (optional)')}</span>
            ) : (
              <SectionLabel>{t('userFeedback.ui.note', 'note (optional)')}</SectionLabel>
            )}
            <Textarea
              aria-label={
                durable ? t('userFeedback.ui.notes', 'Notes (optional)') : t('userFeedback.ui.note', 'note (optional)')
              }
              data-testid="questionnaire-notes"
              className={durable ? 'min-h-11 resize-y rounded-lg bg-po-panel p-2' : 'min-h-11'}
              rows={durable ? 2 : 1}
              value={entry.notes}
              placeholder={
                durable ? undefined : t('userFeedback.ui.notePlaceholder', 'anything the options do not cover')
              }
              onChange={(event) => onDraft(setNotes(draft, index, event.target.value), false)}
              onKeyDown={fieldKeys(() => onCommit(false))}
            />
          </div>
        </div>
        {hasPreviews ? (
          <section
            data-testid="questionnaire-preview"
            aria-label={t('userFeedback.ui.conceptPreview', 'Concept preview')}
            className="flex min-w-0 flex-col gap-3 rounded-md border border-po-border bg-po-bg p-3 @xl:col-span-2"
          >
            <h3 className="text-base font-semibold text-po-hi">
              {typing ? t('userFeedback.ui.answer', 'Your answer') : option?.label}
            </h3>
            <div className="min-w-0 overflow-auto text-base text-po-text">
              {preview ? (
                <Markdown text={preview} loadImage={loadImage} />
              ) : (
                <p className="text-sm text-po-dim">
                  {typing
                    ? t('userFeedback.ui.ownDirection', 'Describe your own direction in the answer field.')
                    : t('userFeedback.ui.noPreview', 'No preview for this option.')}
                </p>
              )}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The questionnaire, standing in for the composer input while the agent waits.
 *
 * Every question is here at once, because the cockpit can see the whole call
 * even though the request it answers can only carry one question's labels.
 * That is what makes the step bar honest: nothing is sent until the reader
 * submits, so going back to a step is just moving a cursor, and the agent is
 * asked exactly once.
 */
export interface QuestionnaireFormProps {
  inline?: boolean;
  control?: FeedbackQueueItem['control'];
  args: Readonly<Record<string, unknown>>;
  requestId: string;
  sessionId: string | null;
  onSubmit: (answers: QuestionAnswer[]) => void;
  onDismiss: () => void;
  autoFocus?: boolean;
  busy?: boolean;
  dismissLabel?: string;
  submitLabel?: string;
  initialDraft?: QuestionnaireDraft;
  initialCurrent?: number;
  initialCollapsed?: boolean;
  /** Leads the action row, such as the card's link back to its session. */
  footerStart?: ReactNode;
}

export function QuestionnaireForm({
  inline = false,
  control,
  args,
  requestId,
  onSubmit,
  onDismiss: cancel,
  sessionId,
  autoFocus = false,
  busy = false,
  dismissLabel,
  submitLabel,
  initialDraft,
  initialCurrent = 0,
  initialCollapsed = false,
  footerStart,
}: QuestionnaireFormProps) {
  const questions = useMemo(() => readPromptQuestions(args), [args]);
  const [localDraft, setLocalDraft] = useState<QuestionnaireDraft>(() => initialDraft ?? emptyDraft(questions.length));
  const [localCurrent, setLocalCurrent] = useState(initialCurrent);
  const draft = control?.draft.answers ?? localDraft;
  const current = control?.draft.step ?? localCurrent;
  const setDraft = (answers: QuestionnaireDraft) =>
    control ? control.edit((previous) => ({ ...previous, answers })) : setLocalDraft(answers);
  const setCurrent = (step: number) =>
    control ? control.edit((previous) => ({ ...previous, step })) : setLocalCurrent(step);
  const [cursor, setCursor] = useState(0);
  // Folded down to the step bar so the reader can scroll the conversation the
  // question is about, then open it again with every draft answer intact.
  const [collapsed, setCollapsed] = useState(initialCollapsed);
  const frame = useRef<HTMLDivElement>(null);
  const loadImage = useCallback((path: string) => loadPreviewImage(sessionId, path), [sessionId]);

  // A new request is a new questionnaire; nothing from the last one carries over.
  useEffect(() => {
    // Remounting on requestId would be the alternative, but the prompt host owns the
    // element, so the reset lives here.
    // oxlint-disable-next-line react/set-state-in-effect
    setLocalDraft(initialDraft ?? emptyDraft(questions.length));
    setLocalCurrent(initialCurrent);
    setCursor(0);
    setCollapsed(initialCollapsed);
  }, [requestId, questions.length, initialDraft, initialCurrent, initialCollapsed]);

  // The agent is blocked on this, so it takes the keyboard the input had.
  useEffect(() => {
    if (autoFocus) frame.current?.focus();
  }, [requestId, autoFocus]);

  const t = useT();
  const question = questions[current];
  const complete = isComplete(draft);

  const move = (next: QuestionnaireDraft, answeredIndex: number, settles: boolean): void => {
    setDraft(next);
    // Follow the reader forwards the way the terminal does, but only on an
    // edit that finished the question, and only while something is still
    // unanswered: jumping after the last answer would take the step they just
    // finished off the screen before they could look at it.
    // Preview choices stay open so the reader can compare before moving on.
    if (questions[answeredIndex]?.options.some((option) => option.preview)) return;
    if (!settles) return;
    const pending = nextUnanswered(next, answeredIndex);
    if (pending >= 0 && pending !== answeredIndex) {
      setCurrent(pending);
      setCursor(0);
    }
  };

  const show = (index: number): void => {
    setCurrent(index);
    setCursor(0);
    setCollapsed(false);
  };

  const submit = (): void => {
    if (!complete || busy) return;
    onSubmit(draftAnswers(questions, draft));
  };

  if (question === undefined) {
    return (
      <div className="flex items-center justify-between gap-3 px-3.5 py-3">
        <span data-testid="questionnaire-empty" className="text-sm text-po-dim">
          {t('userFeedback.ui.unreadable', 'the agent asked something this cockpit could not read')}
        </span>
        <Button variant="outline" size="sm" data-testid="questionnaire-cancel" onClick={cancel}>
          {dismissLabel ?? t('userFeedback.ui.cancel', 'cancel')}
        </Button>
      </div>
    );
  }

  const typing = draftEntry(draft, current).custom !== null;
  // The composer prompt frames itself; the durable card lives in a scrolling panel that already does.
  const framed = !inline && !control;
  return (
    // The keys belong to the frame rather than to any row, so the reader can
    // move between questions and options without tabbing through both.
    <div
      ref={frame}
      tabIndex={-1}
      data-testid="questionnaire"
      className={
        framed
          ? 'flex min-h-0 min-w-0 flex-col overflow-hidden outline-none'
          : 'flex min-h-0 min-w-0 flex-col outline-none'
      }
      onKeyDown={(event) => {
        // Nothing is on screen to act on, so no key may change the answers unseen.
        if (collapsed || busy) return;
        if (control && event.key === 'Escape') return;
        if (
          control &&
          event.key === 'Enter' &&
          !event.metaKey &&
          !event.ctrlKey &&
          event.target !== event.currentTarget
        )
          return;
        if (event.key === 'Escape') {
          event.preventDefault();
          cancel();
          return;
        }
        if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          submit();
          return;
        }
        if (control && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          const choices = frame.current?.querySelectorAll<HTMLButtonElement>('[data-question-choice]');
          if (choices?.length) {
            event.preventDefault();
            const active = Array.from(choices).findIndex((choice) => choice === event.target);
            const index = (active + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length;
            choices[index]?.focus();
          }
          return;
        }
        // While typing an answer the arrows belong to the textarea.
        if (typing) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          const count = question.options.length;
          setCursor((event.key === 'ArrowDown' ? cursor + 1 : cursor - 1 + count) % count);
          return;
        }
        if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
          event.preventDefault();
          const count = questions.length;
          show((event.key === 'ArrowRight' ? current + 1 : current - 1 + count) % count);
          return;
        }
        if (event.key === 'Enter') {
          event.preventDefault();
          const option = question.options[cursor];
          if (option === undefined) {
            submit();
            return;
          }
          move(chooseOption(draft, current, option.label, question.multiSelect), current, !question.multiSelect);
        }
      }}
    >
      {!control || questions.length > 1 ? (
        <div
          className={
            framed
              ? 'flex min-w-0 flex-wrap items-center gap-2 px-3 pt-2.5 pb-2 sm:gap-3 sm:px-3.5'
              : 'flex min-w-0 flex-wrap items-center gap-2 pb-3'
          }
        >
          <StepBar questions={questions} draft={draft} current={current} onPick={show} />
          <span className="min-w-0 flex-1" />
          <Badge size="xs" className="shrink-0 border-transparent bg-po-panel py-0.5 text-po-dim">
            {t('userFeedback.ui.progress', 'Question {index} / {count}', {
              index: current + 1,
              count: questions.length,
            })}
          </Badge>
          {!control ? (
            <Button
              variant="ghost"
              size="icon"
              data-testid="questionnaire-collapse"
              aria-expanded={!collapsed}
              aria-label={collapsed ? t('userFeedback.ui.expand', 'expand') : t('userFeedback.ui.collapse', 'collapse')}
              title={
                collapsed
                  ? t('userFeedback.ui.showAgain', 'show the questions again')
                  : t('userFeedback.ui.foldAway', 'fold away to read the conversation')
              }
              onClick={() => setCollapsed(!collapsed)}
              className="shrink-0 text-po-dim hover:text-po-blue"
            >
              {collapsed ? <ChevronUpIcon className="size-4" /> : <ChevronDownIcon className="size-4" />}
            </Button>
          ) : null}
        </div>
      ) : null}

      {collapsed ? null : (
        <>
          {framed ? <Separator /> : null}

          <div
            className={
              framed
                ? 'max-h-[65dvh] min-h-0 min-w-0 overflow-x-hidden overflow-y-auto px-3 py-3 sm:px-3.5'
                : inline
                  ? 'min-w-0 pb-3'
                  : 'min-w-0'
            }
          >
            <QuestionBody
              durable={!!control}
              question={question}
              index={current}
              draft={draft}
              cursor={cursor}
              onCursor={setCursor}
              loadImage={loadImage}
              onDraft={(next, settles) => move(next, current, settles)}
              onCommit={(settles) => {
                frame.current?.focus();
                move(draft, current, settles);
              }}
            />
          </div>

          {framed ? <Separator /> : null}

          <div
            className={
              framed
                ? 'flex min-w-0 flex-wrap items-center gap-2 px-3 py-2 sm:px-3.5'
                : inline
                  ? 'flex min-w-0 flex-wrap items-center gap-2'
                  : 'flex min-w-0 flex-wrap items-center gap-2 pt-4'
            }
          >
            {footerStart}
            {!control ? (
              <span data-testid="questionnaire-hint" className="min-w-0 truncate text-sm text-po-dim max-sm:hidden">
                <Kbd>←→</Kbd> {' ' + t('userFeedback.ui.hintQuestions', 'questions') + ' · '} <Kbd>↑↓</Kbd>{' '}
                {/* no-untranslated-jsx: ignore - key names on the keyboard */}
                {' ' + t('userFeedback.ui.hintOptions', 'options') + ' · '} <Kbd>enter</Kbd>{' '}
                {question.multiSelect
                  ? t('userFeedback.ui.toggles', 'toggles')
                  : t('userFeedback.ui.selects', 'selects')}{' '}
                {/* no-untranslated-jsx: ignore - key names on the keyboard */}· <Kbd>esc</Kbd>{' '}
                {' ' + t('userFeedback.ui.cancels', 'cancels')}
              </span>
            ) : null}
            {!inline ? (
              <>
                <span className="flex-1" />
                <Button
                  variant="outline"
                  size="md"
                  className="min-h-11"
                  data-testid="questionnaire-cancel"
                  onClick={cancel}
                >
                  {dismissLabel ?? t('userFeedback.ui.cancel', 'cancel')}
                </Button>
              </>
            ) : null}
            <Button
              variant="primary"
              size="md"
              data-testid="questionnaire-submit"
              onClick={submit}
              disabled={!complete || busy}
              title={
                complete
                  ? t('userFeedback.ui.sendAnswers', 'send every answer to the agent')
                  : t('userFeedback.ui.answerFirst', 'answer every question first')
              }
              className="min-h-11 whitespace-normal px-3 sm:px-3.5"
            >
              {submitLabel ?? t('userFeedback.ui.submit', 'submit answers')}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

/** The blocking composer keeps its original envelope and dismissal semantics. */
export function QuestionnairePrompt({ args, dialog, answer, cancel, sessionId }: ToolPromptRenderProps) {
  return QuestionnaireForm({
    args,
    requestId: dialog.id,
    sessionId,
    autoFocus: true,
    onSubmit: (answers) => answer(encodeAnswerEnvelope(answers)),
    onDismiss: cancel,
  });
}
