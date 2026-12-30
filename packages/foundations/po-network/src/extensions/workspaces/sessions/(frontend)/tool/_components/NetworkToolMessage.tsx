import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  resultTextLines,
  toolTone,
} from '@agimon-ai/po-web-components';

import { networkGroupBadge, networkSummary } from '../_lib/networkActivity';

/** A network.send, network.ask or network.reply recorded inside an exec. Collapsed to its summary; the body is the result text. */
export function NetworkToolMessage({ args, result, output, running, isError, toolName }: ToolMessageRenderProps) {
  const t = useT();
  const lines = resultTextLines(result, output);
  const summary = networkSummary(toolName, args, result);
  const groupBadge = networkGroupBadge(result);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={lines.length > 0}>
      {({ expanded }) => (
        <>
          {/* no-untranslated-jsx: ignore - Preserve the technical tool identifier. */}
          <MessageItemHeader title="network">
            <span data-testid="tool-call-network" className="min-w-0 flex-1 truncate text-po-text">
              {summary}
            </span>
            {groupBadge ? (
              <span
                data-testid="tool-call-network-group"
                className="max-w-32 shrink-0 truncate rounded bg-po-rail px-1.5 py-0.5 text-xs text-po-dim"
              >
                {groupBadge}
              </span>
            ) : null}
          </MessageItemHeader>
          {expanded ? (
            <MessageItemBody data-testid="tool-result-network" className="flex flex-col gap-1">
              {running ? (
                <MessageItemStatus tone="running">{t('session.ui.working', 'working')}</MessageItemStatus>
              ) : null}
              {lines.map((line, index) => (
                <span
                  key={`${String(index)}-${line}`}
                  className={`whitespace-pre-wrap break-words ${isError ? 'text-po-red' : 'text-po-dim'}`}
                >
                  {line}
                </span>
              ))}
            </MessageItemBody>
          ) : null}
        </>
      )}
    </MessageItem>
  );
}
