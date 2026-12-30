import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  AgentAvatar,
  Badge,
  Dot,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  toolTone,
} from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import {
  COLLAPSED_RESULT_ROWS,
  intercomCallSummary,
  intercomListView,
  intercomOutcome,
  intercomSender,
  shapeResult,
  teamActionLabel,
} from '../_lib/toolText';

/** How the outgoing bubble settled, as a quiet line beneath it. An answer is its own bubble instead. */
const OUTCOME_LINE = (t: (key: string, fallback: string) => string) =>
  ({
    delivered: { tone: 'neutral', glyph: '\u2713', text: t('team.ui.delivered', 'Delivered') },
    queued: {
      tone: 'running',
      glyph: undefined,
      text: t('team.ui.queuedNotYetConfirmed', 'Queued, not yet confirmed'),
    },
    replied: { tone: 'neutral', glyph: '\u2713', text: t('team.ui.replied', 'Replied') },
  }) as const;

/** The chip beside the sender: what kind of message this session's agent sent. */
const ACTION_CHIP = (t: (key: string, fallback: string) => string): Readonly<Record<string, string>> => ({
  ask: t('team.ui.asked', 'Asked'),
  send: t('team.ui.message', 'Message'),
  reply: t('team.ui.reply', 'Reply'),
});

/** An agent's side of the thread: avatar, bold name, an optional chip or note, then the bubble. */
function AgentTurn({
  name,
  chip,
  state,
  testId,
  children,
}: {
  name: string;
  chip?: ReactNode;
  state?: 'running';
  testId: string;
  children: ReactNode;
}) {
  return (
    <div data-testid={testId} className="flex items-start gap-2">
      <AgentAvatar name={name} size="sm" {...(state ? { state } : {})} />
      <div className="flex min-w-0 flex-col items-start gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-sm">
          <span className="truncate font-semibold text-po-hi">{name}</span>
          {chip}
        </div>
        {children}
      </div>
    </div>
  );
}

/**
 * The intercom tool's timeline item, drawn as a chat thread between agents, as
 * the native card is: this session's agent sends on the right under a neutral
 * action chip, named with its avatar once the tool reports it, with a quiet
 * delivery tick; the recipient sits on the left with its avatar and name,
 * replying while the ask waits and answering in a rail bubble once it has.
 * Actions with no message (members, pending) show the result text as before.
 */
export function IntercomToolMessage({ args, result, output, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  const summary = intercomCallSummary(args, result?.details);
  const listView = running || isError ? null : intercomListView(result?.details, t);
  const hiddenRows = listView ? Math.max(0, listView.rows.length - COLLAPSED_RESULT_ROWS) : 0;
  const collapsed = shapeResult(output, { expanded: false, isPartial: running, isError });
  const outcome =
    running || isError ? { outcome: 'none' as const, who: '', reply: '' } : intercomOutcome(result?.details);
  const line = outcome.outcome === 'none' || outcome.outcome === 'answered' ? null : OUTCOME_LINE(t)[outcome.outcome];
  const message = typeof args.message === 'string' ? args.message.trim() : '';
  const recipient = summary.action === 'reply' ? outcome.who || summary.target : summary.target;
  const sender = intercomSender(result?.details);
  const chip = ACTION_CHIP(t)[summary.action];
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={listView ? hiddenRows > 0 : collapsed.hidden > 0}>
      {({ expanded }) => {
        const shaped = expanded ? shapeResult(output, { expanded: true, isPartial: running, isError }) : collapsed;
        const rows = listView ? (expanded ? listView.rows : listView.rows.slice(0, COLLAPSED_RESULT_ROWS)) : [];
        return (
          <>
            {/* no-untranslated-jsx: ignore - tool identifier */}
            <MessageItemHeader title="intercom">
              <span data-testid="tool-call-intercom" className="flex min-w-0 flex-1 items-center gap-2">
                <span className="text-po-hi">{teamActionLabel(summary.action, t)}</span>
                {recipient ? <span className="shrink-0 text-po-cyan">→ {recipient}</span> : null}
              </span>
            </MessageItemHeader>
            <MessageItemBody data-testid="tool-result-intercom" className="flex flex-col gap-3">
              {/* A failure shows only its reason, as on the phone: the header already marks it failed. */}
              {message && !isError ? (
                <div data-testid="intercom-outgoing" className="flex flex-col items-end gap-1">
                  <div className="flex min-w-0 items-center gap-2 text-sm">
                    {/* Intercom asks go to agents, never the person, so the chip stays neutral. */}
                    {chip ? (
                      <Badge tone="neutral" size="xs">
                        {chip}
                      </Badge>
                    ) : null}
                    {/* The sending agent, never "You": intercom is agents talking to agents. */}
                    {sender ? (
                      <>
                        <AgentAvatar name={sender} size="sm" />
                        <span className="truncate font-semibold text-po-hi">{sender}</span>
                      </>
                    ) : null}
                  </div>
                  <p className="max-w-4/5 rounded-lg bg-po-tint-green px-3 py-2 text-base break-words whitespace-pre-wrap text-po-hi">
                    {message}
                  </p>
                  {line ? (
                    <MessageItemStatus tone={line.tone} glyph={line.glyph}>
                      {line.text}
                    </MessageItemStatus>
                  ) : null}
                  {running && summary.action !== 'ask' ? (
                    <MessageItemStatus tone="running">{t('team.ui.sendingAlt', 'Sending')}</MessageItemStatus>
                  ) : null}
                </div>
              ) : null}
              {running && message && summary.action === 'ask' ? (
                <AgentTurn
                  testId="intercom-replying"
                  name={recipient || 'reply'}
                  state="running"
                  chip={<span className="text-po-dim">{t('team.ui.isReplying', 'is replying')}</span>}
                >
                  <div
                    role="status"
                    aria-label={t('team.ui.recipientReplying', '{name} is replying', {
                      name: recipient || t('team.ui.theRecipient', 'The recipient'),
                    })}
                    className="flex items-center gap-1.5 rounded-lg bg-po-rail px-3 py-3"
                  >
                    <Dot tone="muted" size="md" pulse />
                    <Dot tone="muted" size="md" pulse />
                    <Dot tone="muted" size="md" pulse />
                  </div>
                </AgentTurn>
              ) : null}
              {outcome.outcome === 'answered' ? (
                <AgentTurn
                  testId="intercom-incoming"
                  name={outcome.who}
                  chip={
                    <Badge tone="green" size="xs">
                      {t('team.ui.replied', 'Replied')}
                    </Badge>
                  }
                >
                  <p className="max-w-4/5 rounded-lg bg-po-rail px-3 py-2 text-base break-words whitespace-pre-wrap text-po-hi">
                    {outcome.reply}
                  </p>
                </AgentTurn>
              ) : null}
              {isError ? (
                <p role="alert" className="text-base break-words text-po-red">
                  {shaped.lines.join('\n') || t('team.ui.failed', 'Failed')}
                </p>
              ) : null}
              {listView && !message && !isError ? (
                <ul data-testid={`intercom-${listView.kind}`} className="-mx-2 flex flex-col">
                  {rows.map((row) => (
                    <li
                      key={row.key}
                      data-testid="tool-result-intercom-row"
                      className="flex items-center gap-2.5 rounded-md px-2 py-1.5"
                    >
                      <AgentAvatar name={row.label} seed={row.seed} size="sm" />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate text-sm font-semibold text-po-hi">{row.label}</span>
                        {row.detail ? <span className="truncate text-xs text-po-dim">{row.detail}</span> : null}
                      </span>
                      {row.badge ? (
                        <Badge tone="neutral" size="xs" className="shrink-0">
                          {row.badge}
                        </Badge>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
              {!expanded && hiddenRows > 0 ? (
                <MessageItemStatus expands>
                  {t('team.ui.moreCount', '{count} more', { count: hiddenRows })}
                </MessageItemStatus>
              ) : null}
              {!listView && !message && !isError && shaped.lines.length > 0 ? (
                <p className={`${expanded ? 'whitespace-pre-wrap break-words' : 'truncate'} text-po-dim`}>
                  {shaped.lines.join('\n')}
                </p>
              ) : null}
              {!listView && !expanded && shaped.hidden > 0 ? (
                <MessageItemStatus expands>
                  {t('team.ui.moreLines', '{count} more line(s)', { count: shaped.hidden })}
                </MessageItemStatus>
              ) : null}
            </MessageItemBody>
          </>
        );
      }}
    </MessageItem>
  );
}
