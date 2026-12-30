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
  useAuthorToolsCallSummary,
  useAuthorToolsCollapsedLines,
  useAuthorToolsResultLines,
} from '../_lib/useAuthorToolsToolRender';

/**
 * The use_author_tools tool's timeline item: Use one capability of the current Author viewport. The shell owns
 * the frame, the outcome tone, the status badge, and the expand toggle; this
 * card supplies the header summary and the body lines, and says whether it
 * hides any so the toggle appears only when it reveals something.
 */
export function UseAuthorToolsToolCard({ toolName, args, result, running, isError }: ToolMessageRenderProps) {
  const t = useT();
  const lines = useAuthorToolsResultLines(result);
  const collapsed = collapseLines(lines, useAuthorToolsCollapsedLines, false);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={collapsed.hidden > 0}>
      {({ expanded }) => {
        const view = expanded ? collapseLines(lines, useAuthorToolsCollapsedLines, true) : collapsed;
        return (
          <>
            <MessageItemHeader title={toolName}>
              <span data-testid={`tool-call-${toolName}`} className="min-w-0 flex-1 truncate text-po-text">
                {useAuthorToolsCallSummary(args)}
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
