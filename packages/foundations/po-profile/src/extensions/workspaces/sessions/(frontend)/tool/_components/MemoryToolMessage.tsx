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

import { memorySummary } from '../_lib/memoryActivity';

/** A memory.write or memory.forget recorded inside an exec. Collapsed to its summary; the body is the result text. */
export function MemoryToolMessage({ args, result, output, running, isError, toolName }: ToolMessageRenderProps) {
  const t = useT();
  const lines = resultTextLines(result, output);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable={lines.length > 0}>
      {({ expanded }) => (
        <>
          {/* no-untranslated-jsx: ignore - Preserve the technical tool identifier. */}
          <MessageItemHeader title="memory">
            <span data-testid="tool-call-memory" className="min-w-0 flex-1 truncate text-po-text">
              {memorySummary(toolName, args, t)}
            </span>
          </MessageItemHeader>
          {expanded ? (
            <MessageItemBody data-testid="tool-result-memory" className="flex flex-col gap-1">
              {running ? (
                <MessageItemStatus tone="running">{t('profile.ui.working', 'working')}</MessageItemStatus>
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
