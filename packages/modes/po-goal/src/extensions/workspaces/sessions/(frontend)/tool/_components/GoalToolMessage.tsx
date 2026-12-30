import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  Badge,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageLines,
  toolTone,
} from '@agimon-ai/po-web-components';

import { goalCallSummary, goalResultLines, goalReviewSummary } from '../_lib/goalToolRender';

/**
 * The goal tools' timeline item: complete or blocked, with the summary or
 * reason the agent gave, in the header; the goal manager's outcome line,
 * with the full text once expanded, in the body. A live `goal` call adds the
 * reviewer's score and an `unmet:ci` chip for each criterion it named unmet.
 */
export function GoalToolMessage({ toolName, args, result, running, isError }: ToolMessageRenderProps) {
  const summary = goalCallSummary(toolName, args);
  const collapsed = goalResultLines(toolName, args, result, { expanded: false, isError, isPartial: running });
  const full = goalResultLines(toolName, args, result, { expanded: true, isError, isPartial: running });
  const review = running ? undefined : goalReviewSummary(toolName, result, isError);
  const expandable = full.length > collapsed.length || full.some((item, index) => item.text !== collapsed[index]?.text);
  return (
    <MessageItem tone={toolTone({ running, isError: isError || review?.rejected === true })} expandable={expandable}>
      {({ expanded }: { expanded: boolean }) => (
        <>
          <MessageItemHeader title={toolName}>
            <span
              data-testid={`tool-call-${toolName}`}
              className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1"
            >
              <span className="font-semibold text-po-hi">{summary.action}</span>
              {summary.detail ? <span className="min-w-0 truncate text-po-dim">{summary.detail}</span> : null}
              {summary.metadata.map((value) => (
                <span key={value} className="shrink-0 text-po-dim">
                  · {value}
                </span>
              ))}
              {review?.score === undefined ? null : (
                <Badge
                  data-testid="tool-goal-score"
                  tone={review.rejected ? 'yellow' : 'green'}
                  size="xs"
                  className="shrink-0 tabular-nums"
                >
                  {review.score}/10
                </Badge>
              )}
              {review?.failedCriteria.map((id) => (
                <Badge key={id} data-testid={`tool-goal-unmet-${id}`} tone="red" size="xs" className="shrink-0">
                  {/* no-untranslated-jsx: ignore - reviewer tag identifier matching the [unmet:cN] verdict syntax */}
                  {`unmet:${id}`}
                </Badge>
              ))}
            </span>
          </MessageItemHeader>
          {(expanded ? full : collapsed).length > 0 ? (
            <MessageItemBody data-testid={`tool-result-${toolName}`}>
              <MessageLines lines={expanded ? full : collapsed} />
            </MessageItemBody>
          ) : null}
        </>
      )}
    </MessageItem>
  );
}
