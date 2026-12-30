import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import { MessageItemBody, MessageItemStatus } from '@agimon-ai/po-web-components';

import { listingEntry, listResultView, resultText } from '../_lib/builtinToolView';

/**
 * The body shared by find and ls: Pi's listing lines, collapsed to twenty
 * until the item expands, with the limit warning its details carry. Each line
 * stays on one row: the name leads in full ink and never cuts, its folder
 * follows dimmed and is the part that truncates.
 */
export function ListingBody({
  tool,
  limitKey,
  limitUnit,
  expanded,
  props,
}: {
  tool: string;
  limitKey: string;
  limitUnit: string;
  expanded: boolean;
  props: ToolMessageRenderProps;
}) {
  const t = useT();
  const { result, output, running, isError } = props;
  if (isError) {
    return (
      <MessageItemBody data-testid={`tool-result-${tool}`} className="flex flex-col">
        <span className="whitespace-pre-wrap break-words text-po-red">{resultText(result, output)}</span>
      </MessageItemBody>
    );
  }
  if (result === null) {
    return running ? (
      <MessageItemBody data-testid={`tool-result-${tool}`}>
        <MessageItemStatus tone="running">{t('builtin.ui.running', 'running')}</MessageItemStatus>
      </MessageItemBody>
    ) : null;
  }
  const view = listResultView(result, output, expanded, limitKey, limitUnit, t);
  if (view.lines.length === 0 && view.truncated === undefined) return null;
  return (
    <MessageItemBody data-testid={`tool-result-${tool}`} className="flex flex-col font-mono">
      {view.lines.map((line, index) => {
        const entry = listingEntry(line);
        return (
          <span key={`${String(index)}-${line}`} title={line} className="flex min-w-0 items-baseline gap-2">
            <span className="max-w-full shrink-0 truncate text-po-text">{entry.name}</span>
            {entry.folder.length > 0 ? <span className="min-w-0 truncate text-po-dim">{entry.folder}</span> : null}
          </span>
        );
      })}
      {view.hidden > 0 ? (
        <MessageItemStatus expands>
          {t('builtin.ui.moreLines', '{count} more lines', { count: view.hidden })}
        </MessageItemStatus>
      ) : null}
      {view.truncated !== undefined ? <span className="text-po-yellow">{view.truncated}</span> : null}
    </MessageItemBody>
  );
}

/** Whether the listing hides lines while collapsed, so the item can offer its toggle. */
export function listingExpandable(props: ToolMessageRenderProps, limitKey: string, limitUnit: string): boolean {
  if (props.result === null || props.isError) return false;
  return listResultView(props.result, props.output, false, limitKey, limitUnit).hidden > 0;
}
