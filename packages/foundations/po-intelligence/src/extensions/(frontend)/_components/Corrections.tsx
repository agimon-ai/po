import { useLocale, useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
  Textarea,
} from '@agimon-ai/po-web-components';

import type { PageDocument } from '../../../types/objectivesPage';
import { correctionNote, correctionStatus, type ObjectivesClient, shownTime } from '../_lib/objectivesModel';
import { MAX_CORRECTION, useCorrections } from '../_lib/useObjectives';

/** Tells the assistant what is wrong with its page. It changes no number: the assistant answers and fixes the page. */
export function Corrections({
  client,
  page,
  refresh,
  defaultOpen,
}: {
  client: ObjectivesClient | undefined;
  page: PageDocument;
  refresh?: (signal: AbortSignal) => Promise<void>;
  defaultOpen?: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const { corrections, text, state, write, send } = useCorrections(client, page, refresh);
  const label = t('intelligence.objectives.correction.label', 'What is wrong?');
  return (
    <Sheet {...(defaultOpen ? { defaultOpen } : {})}>
      <SheetTrigger asChild>
        <Button variant="outline" size="sm">
          {t('intelligence.objectives.correction.open', 'Correct')}
        </Button>
      </SheetTrigger>
      <SheetContent aria-describedby={undefined}>
        <SheetHeader>
          <SheetTitle>{t('intelligence.objectives.correction.title', 'Correct this page')}</SheetTitle>
        </SheetHeader>
        <form
          className="grid gap-2 border-b border-po-border-soft p-4"
          onSubmit={(event) => {
            event.preventDefault();
            void send();
          }}
        >
          <Textarea
            aria-label={label}
            placeholder={label}
            rows={4}
            maxLength={MAX_CORRECTION}
            value={text}
            readOnly={state === 'sending'}
            onChange={(event) => write(event.target.value)}
          />
          <Button
            type="submit"
            variant="primary"
            className="justify-self-start"
            loading={state === 'sending'}
            disabled={!text.trim() || state === 'sending' || state === 'changed'}
          >
            {state === 'not-sent' || state === 'not-verified'
              ? t('intelligence.objectives.retry', 'Try again')
              : t('intelligence.objectives.correction.send', 'Send')}
          </Button>
          <p role="status" className="text-sm text-po-dim empty:hidden">
            {correctionNote(t, state)}
          </p>
        </form>
        <ul className="min-h-0 flex-1 divide-y divide-po-border-soft overflow-y-auto px-4">
          {corrections.map((correction) => (
            <li key={correction.correctionId} className="grid gap-1 py-3">
              <p className="whitespace-pre-wrap text-base text-po-text [overflow-wrap:anywhere]">{correction.text}</p>
              <p className="text-sm text-po-dim">
                {correctionStatus(t, page.positions, page.positionId, correction)}
                {' · '}
                {shownTime(t, correction.answer?.at ?? correction.writtenAt, locale)}
              </p>
              {correction.answer ? (
                <p className="whitespace-pre-wrap border-l border-po-border pl-3 text-base text-po-text [overflow-wrap:anywhere]">
                  {correction.answer.text}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      </SheetContent>
    </Sheet>
  );
}
