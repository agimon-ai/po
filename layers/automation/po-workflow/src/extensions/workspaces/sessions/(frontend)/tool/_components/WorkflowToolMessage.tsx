import { useT, type ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  Badge,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageLines,
  SectionLabel,
  toolTone,
} from '@agimon-ai/po-web-components';

import {
  type WorkflowStructuredView,
  workflowCallSummary,
  workflowFailureReason,
  workflowResultLines,
  workflowStructuredView,
  workflowToolHeaderTarget,
  workflowToolName,
  workflowToolTitle,
} from '../_lib/workflowToolRender';

/** The tools whose failure answers with an `{ error }` payload, shown as the reason alone. */
const REASON_ONLY_FAILURES = new Set(['list_workflows', 'workflow_run', 'workflow_tools']);

/** A structured result laid out: the key figure, then (expanded) labelled figures, rows with chips, and a quiet note. */
function WorkflowStructured({ view, expanded }: { view: WorkflowStructuredView; expanded: boolean }) {
  return (
    <div className="flex flex-col gap-3">
      <span className="font-semibold text-po-hi">{view.headline}</span>
      {expanded && view.facts.length > 0 ? (
        <dl className="flex flex-wrap gap-x-6 gap-y-2">
          {view.facts.map((fact) => (
            <div key={fact.label} className="flex min-w-0 flex-col gap-0.5">
              <dt>
                <SectionLabel>{fact.label}</SectionLabel>
              </dt>
              <dd className="truncate font-mono text-sm text-po-text">{fact.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {expanded && view.rows.length > 0 ? (
        <ul className="flex flex-col gap-2">
          {view.rows.map((row) => (
            <li key={row.key} className="flex min-w-0 items-center gap-3">
              <span className="shrink-0 text-po-text">{row.title}</span>
              {row.detail !== undefined ? (
                <span className="min-w-0 flex-1 truncate text-sm text-po-faint">{row.detail}</span>
              ) : (
                <span className="flex-1" />
              )}
              {row.chip !== undefined ? (
                <Badge tone={row.chip.tone} size="xs" className="shrink-0">
                  {row.chip.label}
                </Badge>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {expanded && view.note !== undefined ? <span className="text-sm text-po-faint">{view.note}</span> : null}
    </div>
  );
}

/**
 * The workflow tools' timeline item, the web analog of renderWorkflowToolCall
 * and renderWorkflowToolResult: `action · target · flags` in the header and
 * the shape-specific summary lines in the body. A JSON result with no layout
 * of its own (the failed-run list, any other structured payload) is laid out
 * from the same view model the native card uses rather than printed, and a
 * failed call answering with an `{ error }` payload shows only its reason.
 */
export function WorkflowToolMessage({ toolName, args, result, output, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  const name = workflowToolName(toolName);
  const title = workflowToolTitle(t, name, args);
  const summary = workflowCallSummary(t, name, args);
  const headerTarget = workflowToolHeaderTarget(name, args);
  const detail = [headerTarget, ...summary.metadata].filter((value): value is string => value !== undefined);
  const reasonOnly = isError && !running && REASON_ONLY_FAILURES.has(name);
  // The view model decides, as on native: shapes with their own lines return undefined.
  const structured = running || isError ? undefined : workflowStructuredView(t, name, args, result);
  const structuredWithTool =
    structured === undefined
      ? undefined
      : {
          ...structured,
          facts: [...structured.facts, { label: t('workflow.tool.fact.tool', 'tool'), value: toolName }],
        };
  const collapsed = workflowResultLines(t, name, args, result, { expanded: false, isError, isPartial: running });
  const rawFull = workflowResultLines(t, name, args, result, { expanded: true, isError, isPartial: running });
  const full =
    rawFull.length > 0 && !running && !isError
      ? [
          ...rawFull,
          { text: t('workflow.tool.fact.toolLine', 'tool {name}', { name: toolName }), tone: 'dim' as const },
        ]
      : rawFull;
  const expandable = reasonOnly
    ? false
    : structuredWithTool !== undefined
      ? structuredWithTool.facts.length + structuredWithTool.rows.length > 0 || structuredWithTool.note !== undefined
      : full.length > collapsed.length;
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={expandable}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={title}>
            <span data-testid={`tool-call-${toolName}`} className="flex min-w-0 flex-1 items-center gap-2">
              {detail.length > 0 ? <span className="min-w-0 truncate text-po-dim">{detail.join(' · ')}</span> : null}
            </span>
          </MessageItemHeader>
          {reasonOnly ? (
            <MessageItemBody data-testid={`tool-result-${toolName}`}>
              <p className="whitespace-pre-wrap break-words text-po-red">{workflowFailureReason(t, result, output)}</p>
            </MessageItemBody>
          ) : structuredWithTool !== undefined ? (
            <MessageItemBody data-testid={`tool-result-${toolName}`}>
              <WorkflowStructured view={structuredWithTool} expanded={expanded} />
            </MessageItemBody>
          ) : (expanded ? full : collapsed).length > 0 ? (
            <MessageItemBody data-testid={`tool-result-${toolName}`}>
              <MessageLines lines={expanded ? full : collapsed} />
            </MessageItemBody>
          ) : null}
        </>
      )}
    </MessageItem>
  );
}
