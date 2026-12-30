import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  HashlineLines,
  hashlineBody,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  resultTextLines,
  ToolPathLink,
  toolTone,
  ViewableImage,
} from '@agimon-ai/po-web-components';

import { readCallView, resultImages } from '../_lib/readToolView';

/**
 * The read tool's timeline item, the web half of its renderCall and
 * renderResult: the call summary in the header and, when expanded, the
 * anchored lines with a line-number gutter in the body. A failure shows the
 * tool's message in red inside the expanded body instead.
 */
export function ReadToolMessage({
  args,
  result,
  output,
  running,
  isError,
  fileTabFor,
  openTransientTab,
}: ToolMessageRenderProps) {
  const t = useT();
  const view = readCallView(args, t);
  const images = resultImages(result?.content ?? []);
  // A read is the one call whose file the session usually has not changed, so
  // this is the link that opens it read-only rather than in its history.
  const tab = fileTabFor(view.path);
  const body = result === null || isError ? null : hashlineBody(result, output, 'read', true);
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable defaultExpanded={false}>
      {({ expanded }) => {
        return (
          <>
            {/* no-untranslated-jsx: ignore - Tool identifier matches the invocation. */}
            <MessageItemHeader title="read">
              <span data-testid="tool-call-read" className="flex min-w-0 flex-1 items-center gap-2">
                <ToolPathLink
                  path={view.path}
                  {...(tab === undefined ? {} : { onOpen: () => openTransientTab(tab) })}
                />
                {view.details.length > 0 ? (
                  <span className="min-w-0 truncate text-po-faint" title={view.details.join(' · ')}>
                    · {view.details.join(' · ')}
                  </span>
                ) : null}
              </span>
            </MessageItemHeader>
            {expanded ? (
              isError ? (
                <MessageItemBody data-testid="tool-result-read" className="flex flex-col">
                  <MessageItemStatus tone="error">{t('read.ui.failed', 'failed')}</MessageItemStatus>
                  {resultTextLines(result, output).map((line, index) => (
                    <span key={`${String(index)}-${line}`} className="whitespace-pre-wrap break-words text-po-red">
                      {line}
                    </span>
                  ))}
                </MessageItemBody>
              ) : body === null ? (
                running ? (
                  <MessageItemBody data-testid="tool-result-read">
                    <MessageItemStatus tone="running">{t('read.ui.running', 'running')}</MessageItemStatus>
                  </MessageItemBody>
                ) : null
              ) : body.shown.length === 0 && body.notice === undefined && images.length === 0 ? null : (
                <MessageItemBody data-testid="tool-result-read" className="flex flex-col gap-1">
                  {/* A read body is one file with no heading of its own, so the
                      call's path is what names the grammar for it. */}
                  <HashlineLines lines={body.shown} gutter={body.gutter} path={view.path} />
                  {images.map((image, index) => (
                    <ViewableImage
                      key={`${image.mimeType}:${String(index)}`}
                      src={`data:${image.mimeType};base64,${image.data}`}
                      alt={t('read.ui.resultImage', 'Read result {index}', { index: index + 1 })}
                      data-testid="tool-result-read-image"
                      className="h-auto max-h-96 max-w-full rounded-md border border-po-border-soft object-contain"
                    />
                  ))}
                  {body.notice !== undefined ? <span className="text-po-dim">{body.notice}</span> : null}
                </MessageItemBody>
              )
            ) : null}
          </>
        );
      }}
    </MessageItem>
  );
}
