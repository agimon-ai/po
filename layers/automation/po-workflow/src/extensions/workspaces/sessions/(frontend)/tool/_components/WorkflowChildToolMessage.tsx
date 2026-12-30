import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  Badge,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  toolTone,
} from '@agimon-ai/po-web-components';

import {
  type WorkflowChildChip,
  workflowChildRunningLabel,
  workflowChildSummary,
  workflowChildToolTitle,
  workflowChildView,
} from '../_lib/workflowChildToolView';
import { type WorkflowFact, type WorkflowRow, workflowFailureReason } from '../_lib/workflowToolRender';

function Headline({ text, chip }: { text: string; chip?: WorkflowChildChip | undefined }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      {text ? <span className="min-w-0 truncate font-semibold text-po-hi">{text}</span> : null}
      {chip ? (
        <Badge tone={chip.tone} size="xs">
          {chip.label}
        </Badge>
      ) : null}
    </div>
  );
}

function Facts({ facts }: { facts: readonly WorkflowFact[] }) {
  if (facts.length === 0) return null;
  return (
    <dl className="flex flex-wrap gap-x-5 gap-y-2">
      {facts.map((fact) => (
        <div key={fact.label} className="flex min-w-0 flex-col gap-0.5">
          <dt className="text-sm font-semibold text-po-dim first-letter:uppercase">{fact.label}</dt>
          <dd className="truncate font-mono text-po-text text-sm">{fact.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function Rows({ title, rows }: { title: string; rows: readonly WorkflowRow[] }) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-sm font-semibold text-po-dim first-letter:uppercase">{title}</span>
      <ul className="flex flex-col gap-1.5">
        {rows.map((row) => (
          <li key={row.key} className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate text-po-text">{row.title}</span>
            {row.chip ? (
              <Badge tone={row.chip.tone} size="xs">
                {row.chip.label}
              </Badge>
            ) : null}
            {row.detail ? <span className="min-w-0 truncate text-po-faint text-sm">{row.detail}</span> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * The workflow child tools' timeline item: the job, invocation or criteria
 * count in the header, the key figure and its chip as the collapsed
 * preview, and the facts and compact lists once expanded. Results are parsed
 * in workflowChildToolView, so JSON is laid out, never printed.
 */
export function WorkflowChildToolMessage({ toolName, args, result, output, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  const title = workflowChildToolTitle(t, toolName);
  const summary = workflowChildSummary(t, toolName, args);
  const rawView = running || isError ? undefined : workflowChildView(t, toolName, args, result);
  const view =
    rawView === undefined || rawView.text !== undefined
      ? rawView
      : {
          ...rawView,
          facts: [...rawView.facts, { label: t('workflow.tool.fact.tool', 'tool'), value: toolName }],
        };
  const expandable =
    view !== undefined &&
    (view.facts.length > 0 ||
      view.sections.length > 0 ||
      view.error !== undefined ||
      view.note !== undefined ||
      (view.text?.length ?? 0) > 1);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={expandable}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={title}>
            <span data-testid={`tool-call-${toolName}`} className="flex min-w-0 flex-1 items-center gap-2">
              {summary.primary ? <span className="shrink-0 font-semibold text-po-hi">{summary.primary}</span> : null}
              {summary.detail.map((value) => (
                <span key={value} className="min-w-0 truncate text-po-dim">
                  {summary.primary ? `· ${value}` : value}
                </span>
              ))}
            </span>
          </MessageItemHeader>
          {isError ? (
            <MessageItemBody data-testid={`tool-result-${toolName}`}>
              <div className="whitespace-pre-wrap break-words text-po-red">
                {workflowFailureReason(t, result, output)}
              </div>
            </MessageItemBody>
          ) : running ? (
            <MessageItemBody data-testid={`tool-result-${toolName}`}>
              <MessageItemStatus tone="running">{workflowChildRunningLabel(t, toolName)}</MessageItemStatus>
            </MessageItemBody>
          ) : view === undefined ? null : view.text ? (
            <MessageItemBody data-testid={`tool-result-${toolName}`}>
              <div className="flex flex-col gap-0.5 text-po-text">
                {(expanded ? view.text : view.text.slice(0, 1)).map((text, index) => (
                  <div key={`${String(index)}-${text}`} className="whitespace-pre-wrap break-words">
                    {text}
                  </div>
                ))}
              </div>
            </MessageItemBody>
          ) : (
            <MessageItemBody data-testid={`tool-result-${toolName}`}>
              <div className="flex flex-col gap-3">
                <Headline text={view.headline} chip={view.chip} />
                {expanded ? (
                  <>
                    {view.error ? (
                      <div className="whitespace-pre-wrap break-words text-po-red">{view.error}</div>
                    ) : null}
                    <Facts facts={view.facts} />
                    {view.sections.map((section) => (
                      <Rows key={section.title} title={section.title} rows={section.rows} />
                    ))}
                    {view.note ? <p className="text-po-faint text-sm">{view.note}</p> : null}
                  </>
                ) : null}
              </div>
            </MessageItemBody>
          )}
        </>
      )}
    </MessageItem>
  );
}
