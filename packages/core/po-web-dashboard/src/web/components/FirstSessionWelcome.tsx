import { useT } from '@agimon-ai/po-core/web';
import { Badge, Button, CheckIcon, EmptyState, SendIcon } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import { crewPortrait, starterPoCopy, startersFor, type StarterPo } from '../lib/starterPos';

/** Layouts can offer examples as drafts instead of sending them immediately. */
export function FirstSessionWelcome({
  po,
  name,
  interests,
  onAsk,
  onInsertDraft,
  checklist,
}: {
  po: StarterPo;
  name: string;
  interests: string;
  onAsk: (ask: string) => void;
  onInsertDraft?: ((text: string) => void) | undefined;
  /** What first run left out, under the starters. */
  checklist?: ReactNode;
}) {
  const t = useT();
  const copy = starterPoCopy(po, t);
  const starters = startersFor(po, interests, t);
  // The lead line belongs to the Po's own first starter, not to one made from the person's interests.
  const lead = starters[0] === copy.starters[0] ? copy.lead : undefined;
  return (
    <EmptyState
      data-testid="first-session-welcome"
      size="page"
      surface="plain"
      title={
        <span className="flex flex-col items-center gap-4">
          <img
            src={onInsertDraft ? crewPortrait(po.alias, 'body').src : po.avatar}
            alt=""
            aria-hidden="true"
            className="size-20 shrink-0 object-contain"
          />
          <span className="text-2xl">
            {name
              ? t('webDashboard.firstSession.greetingNamed', "Hi {name}, I'm {po}.", { name, po: copy.name })
              : t('webDashboard.firstSession.greeting', "Hi, I'm {po}.", { po: copy.name })}
          </span>
        </span>
      }
      description={
        lead === undefined
          ? t(
              'webDashboard.firstSession.ask',
              'Ask me anything, about your work or about Po itself. Pick one to start:',
            )
          : t(
              'webDashboard.firstSession.askSafe',
              "Ask me anything, about your work or about Po itself. Here's a safe place to start:",
            )
      }
    >
      {/* A set width: the empty state sizes its column to the widest row, and short starters would shrink it. */}
      <div className="mt-2 flex w-96 max-w-full flex-col gap-1.5">
        {starters.map((ask, index) => (
          <Button
            key={ask}
            variant="outline"
            size="card"
            onClick={() => (onInsertDraft ?? onAsk)(ask)}
            // The first starter leads, so the person has one obvious place to begin.
            className={`flex-row items-center gap-3 bg-po-panel px-3 py-2 ${index === 0 ? 'border-po-selected' : ''}`}
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="whitespace-normal text-base text-po-hi">{ask}</span>
              {index === 0 && lead !== undefined ? <span className="text-sm text-po-dim">{lead}</span> : null}
            </span>
            {onInsertDraft ? null : <SendIcon aria-hidden className="size-3.5 shrink-0 text-po-faint" />}
          </Button>
        ))}
      </div>
      {/* Explicit, not magic: the person can see why Po answers questions about itself. */}
      <Badge tone="green" size="sm" className="mt-1">
        <CheckIcon className="size-3" />
        {t('webDashboard.firstSession.helpModeOn', 'Help mode is on')}
      </Badge>
      {checklist}
    </EmptyState>
  );
}
