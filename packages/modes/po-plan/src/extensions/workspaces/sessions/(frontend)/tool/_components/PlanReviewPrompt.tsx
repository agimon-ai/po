import { useT } from '@agimon-ai/po-core/web';
import type { ToolPromptRenderProps } from '@agimon-ai/po-core/web';
import {
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  handleOptionListKey,
  OptionList,
  optionListHint,
  SectionLabel,
} from '@agimon-ai/po-web-components';
import { useEffect, useRef, useState } from 'react';

/** Keeps the pending decision available without covering the plan being reviewed. */
export function PlanReviewPrompt({
  dialog,
  answer,
  cancel,
  defaultExpanded = true,
}: Pick<ToolPromptRenderProps, 'dialog' | 'answer' | 'cancel'> & { defaultExpanded?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(defaultExpanded);
  const [cursor, setCursor] = useState(0);
  const frame = useRef<HTMLFieldSetElement>(null);

  useEffect(() => frame.current?.querySelector<HTMLElement>('[role="listbox"]')?.focus(), [dialog.id]);
  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      cancel();
    };
    element.addEventListener('keydown', onKeyDown);
    return () => element.removeEventListener('keydown', onKeyDown);
  }, [cancel]);

  return (
    <Collapsible open={open} onOpenChange={setOpen} asChild>
      <fieldset
        ref={frame}
        aria-label={t('plan.ui.planReview', 'Plan review')}
        data-testid="plan-review-prompt"
        className="m-0 flex min-w-0 flex-col overflow-hidden border-0 p-0"
      >
        <CollapsibleTrigger asChild>
          <Button
            variant="ghost"
            aria-label={
              open
                ? t('plan.ui.collapsePlanReview', 'Collapse plan review')
                : t('plan.ui.expandPlanReview', 'Expand plan review')
            }
            className="h-11 w-full justify-between rounded-none px-3.5"
          >
            <SectionLabel>{t('plan.ui.planReviewLowercase', 'plan review')}</SectionLabel>
            {!open ? (
              <span className="ml-auto text-sm font-normal text-po-dim">
                {t('plan.ui.awaitingDecision', 'Awaiting decision')}
              </span>
            ) : null}
            {open ? <ChevronDownIcon size={16} /> : <ChevronRightIcon size={16} />}
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="flex flex-col gap-1 px-3.5 pb-2">
            <p className="text-base font-semibold leading-relaxed text-po-hi">{dialog.title}</p>
            <p className="text-sm leading-relaxed text-po-dim">
              {t(
                'plan.ui.reviewThePlanInTheConversationBeforeChoosingWhatHappensNext',
                'Review the plan in the conversation before choosing what happens next.',
              )}
            </p>
          </div>
          <OptionList
            options={dialog.options}
            cursor={cursor}
            onCursorChange={setCursor}
            onSelect={answer}
            onFocus={(event) => {
              const index = Array.from(event.currentTarget.children).indexOf(event.target);
              if (index !== -1) setCursor(index);
            }}
            tabIndex={-1}
            onKeyDown={(event) => {
              handleOptionListKey(event, {
                options: dialog.options,
                cursor,
                onCursorChange: setCursor,
                onSelect: answer,
              });
            }}
            testIdPrefix="plan-review-option"
            className="max-h-48 px-3.5 pb-3 outline-none"
          />
          <div className="flex items-center gap-2 border-t border-po-border-soft px-3.5 py-2">
            <span className="text-sm text-po-dim">
              {t('plan.controls.reviewKeyboard', '{hint} · Esc cancels', {
                hint: optionListHint(dialog.options.length),
              })}
            </span>
            <Button variant="outline" size="sm" data-testid="plan-review-cancel" className="ml-auto" onClick={cancel}>
              {t('plan.ui.cancelLowercase', 'cancel')}
            </Button>
          </div>
        </CollapsibleContent>
      </fieldset>
    </Collapsible>
  );
}
