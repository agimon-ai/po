import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  SyntaxLine,
  ToolPathLink,
  toolTone,
  useSyntaxLines,
} from '@agimon-ai/po-web-components';

import { resultText, type WriteCallView, writeCallView } from '../_lib/builtinToolView';

/**
 * The numbered preview, coloured as the file it is about to become.
 *
 * Its own component so the highlighting hook has somewhere to live: the body
 * around it is picked inside a render prop. The preview is a prefix of the
 * content, so it parses as the file it came from up to wherever it was cut.
 */
function WritePreview({ view, path }: { view: WriteCallView; path: string }) {
  const spans = useSyntaxLines(view.preview.map((line) => line.text).join('\n'), { path });
  return (
    <>
      {view.preview.map((line, index) => (
        <span key={line.number} className="flex gap-2">
          <span className="shrink-0 text-right text-po-faint" style={{ width: `${String(view.gutter)}ch` }}>
            {line.number}
          </span>
          <SyntaxLine
            spans={spans?.[index]}
            text={line.text}
            className="min-w-0 whitespace-pre-wrap break-words text-po-text"
          />
        </span>
      ))}
    </>
  );
}

/**
 * The write tool's timeline item: `path · N chars` in the header. Pi's write
 * result is silent on success, so expanding shows the numbered file content.
 * A failure shows the tool's message in red instead.
 */
export function WriteToolMessage({
  args,
  result,
  output,
  running,
  isError,
  fileTabFor,
  openTransientTab,
}: ToolMessageRenderProps) {
  const t = useT();
  const collapsed = writeCallView(args, false, t);
  // The header names a file the tool is writing, so the reader can open it
  // rather than hunt for it; nothing installed to show files leaves it as text.
  const tab = fileTabFor(collapsed.path);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable>
      {({ expanded }) => {
        const view = expanded ? writeCallView(args, true, t) : collapsed;
        return (
          <>
            {/* no-untranslated-jsx: ignore - Tool identifier matches the invocation. */}
            <MessageItemHeader title="write">
              <span data-testid="tool-call-write" className="flex min-w-0 flex-1 items-center gap-2">
                <ToolPathLink
                  path={view.path}
                  {...(tab === undefined ? {} : { onOpen: () => openTransientTab(tab) })}
                />
                <span className="min-w-0 truncate text-po-faint" title={view.size}>
                  · {view.size}
                </span>
              </span>
            </MessageItemHeader>
            {!expanded ? null : isError ? (
              <MessageItemBody data-testid="tool-result-write" className="flex flex-col">
                <span className="whitespace-pre-wrap break-words text-po-red">{resultText(result, output)}</span>
              </MessageItemBody>
            ) : view.preview.length === 0 ? (
              running ? (
                <MessageItemBody data-testid="tool-result-write">
                  <MessageItemStatus tone="running">{t('builtin.ui.running', 'running')}</MessageItemStatus>
                </MessageItemBody>
              ) : null
            ) : (
              <MessageItemBody data-testid="tool-result-write" className="flex flex-col font-mono">
                <WritePreview view={view} path={view.path} />
                {view.hidden > 0 ? (
                  <MessageItemStatus expands>
                    {t('builtin.ui.moreLines', '{count} more lines', { count: view.hidden })}
                  </MessageItemStatus>
                ) : null}
                {running ? (
                  <MessageItemStatus tone="running">{t('builtin.ui.running', 'running')}</MessageItemStatus>
                ) : null}
              </MessageItemBody>
            )}
          </>
        );
      }}
    </MessageItem>
  );
}
