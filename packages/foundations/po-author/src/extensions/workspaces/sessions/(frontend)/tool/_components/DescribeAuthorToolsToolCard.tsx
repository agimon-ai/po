import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  collapseLines,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  MessageLines,
  toolTone,
} from '@agimon-ai/po-web-components';

import {
  describeAuthorToolsCallSummary,
  describeAuthorToolsCollapsedLines,
  describeAuthorToolsResultLines,
} from '../_lib/describeAuthorToolsToolRender';

/**
 * The describe_author_tools tool's timeline item: Describe the current Author viewport capabilities. The shell owns
 * the frame, the outcome tone, the status badge, and the expand toggle; this
 * card supplies the header summary and the body lines, and says whether it
 * hides any so the toggle appears only when it reveals something.
 */
export function DescribeAuthorToolsToolCard({ toolName, args, result, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  const lines = describeAuthorToolsResultLines(result);
  const collapsed = collapseLines(lines, describeAuthorToolsCollapsedLines, false);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={collapsed.hidden > 0}>
      {({ expanded }) => {
        const view = expanded ? collapseLines(lines, describeAuthorToolsCollapsedLines, true) : collapsed;
        return (
          <>
            <MessageItemHeader title={toolName}>
              <span data-testid={`tool-call-${toolName}`} className="min-w-0 flex-1 truncate text-po-text">
                {describeAuthorToolsCallSummary(args)}
              </span>
            </MessageItemHeader>
            {view.shown.length > 0 ? (
              <MessageItemBody data-testid={`tool-result-${toolName}`} className="flex flex-col gap-1">
                <MessageLines lines={view.shown} />
                {view.hidden > 0 ? (
                  <MessageItemStatus expands>
                    {t('author.ui.moreLines', '{count} more line(s)', { count: view.hidden })}
                  </MessageItemStatus>
                ) : null}
              </MessageItemBody>
            ) : null}
          </>
        );
      }}
    </MessageItem>
  );
}
