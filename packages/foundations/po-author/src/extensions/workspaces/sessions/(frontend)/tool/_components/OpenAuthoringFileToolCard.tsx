import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  Button,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  MessageLines,
  toolTone,
} from '@agimon-ai/po-web-components';
import { useEffect } from 'react';

import { authorCanvasTypeSlot } from '../../../../../../types/authorCanvasType';
import { authorFileTab } from '../../_components/AuthorDocumentPanel';
import { publishAuthorCanvasTypes } from '../../_lib/authorCanvasTypes';
import { authorFileName } from '../../_lib/authorFiles';

export function openAuthoringFileTab(
  path: string,
  openTransientTab: ToolMessageRenderProps['openTransientTab'],
  openTab: ToolMessageRenderProps['openTab'],
  alias?: string,
): void {
  const tab = authorFileTab(path, alias);
  openTransientTab(tab);
  openTab(tab.id);
}

export function resultPath(result: ToolMessageRenderProps['result']): string | undefined {
  if (typeof result?.details !== 'object' || result.details === null || !('path' in result.details)) return undefined;
  return typeof result.details.path === 'string' ? result.details.path : undefined;
}

export function OpenAuthoringFileToolCard({
  args,
  result,
  running,
  isError,
  output,
  openTransientTab,
  openTab,
  sessionId,
  slotData,
}: ToolMessageRenderProps) {
  const t = useT();
  const path = resultPath(result);
  // The agent may open a canvas nobody views; this card renders, so plugin canvas types reach that canvas.
  const canvasTypeFills = slotData?.(authorCanvasTypeSlot);
  useEffect(() => {
    if (sessionId !== null && canvasTypeFills !== undefined) publishAuthorCanvasTypes(sessionId, canvasTypeFills);
  }, [canvasTypeFills, sessionId]);
  const unavailable = !running && !isError && result !== null && path === undefined;
  const errorLines = isError
    ? (output ?? '')
        .trim()
        .split(/\r?\n/u)
        .filter(Boolean)
        .slice(0, 4)
        .map((text) => ({ text, tone: 'error' as const }))
    : [];
  const requestedPath = typeof args.path === 'string' ? args.path : 'document';
  // The summary names the file; the full path waits behind the expand toggle so it never truncates to a letter.
  const fullPath = path ?? (typeof args.path === 'string' ? args.path : undefined);
  const fileName = fullPath === undefined ? requestedPath : authorFileName(fullPath);
  const alias =
    typeof result?.details === 'object' &&
    result.details !== null &&
    'alias' in result.details &&
    typeof result.details.alias === 'string'
      ? result.details.alias
      : undefined;
  return (
    <MessageItem tone={toolTone({ running, isError: isError || unavailable })} expandable={fullPath !== undefined}>
      {({ expanded }) => (
        <>
          {/* no-untranslated-jsx: ignore - Preserve the technical tool identifier. */}
          <MessageItemHeader title="open_authoring_file">
            <span data-testid="tool-call-open_authoring_file" className="min-w-0 flex-1 truncate text-po-text">
              {alias === undefined ? fileName : `${alias} · ${fileName}`}
            </span>
          </MessageItemHeader>
          {!isError || errorLines.length > 0 ? (
            <MessageItemBody data-testid="tool-result-open_authoring_file" className="flex flex-col gap-1">
              {errorLines.length > 0 ? <MessageLines lines={errorLines} /> : null}
              {expanded && fullPath !== undefined ? <MessageLines lines={[{ text: fullPath, tone: 'dim' }]} /> : null}
              {!isError ? (
                <MessageItemStatus tone={unavailable ? 'error' : running ? 'running' : undefined}>
                  {running
                    ? t('author.ui.statusValidating', 'validating')
                    : unavailable
                      ? t('author.ui.statusUnavailable', 'unavailable')
                      : path === undefined
                        ? t('author.ui.statusWaiting', 'waiting')
                        : t('author.ui.statusReady', 'ready')}
                </MessageItemStatus>
              ) : null}
              {!running && !isError && path !== undefined ? (
                <Button
                  size="xs"
                  variant="outline"
                  data-testid="author-open-file"
                  onClick={() => openAuthoringFileTab(path, openTransientTab, openTab, alias)}
                >
                  {t('author.ui.openInAuthorLower', 'open in Author')}
                </Button>
              ) : null}
            </MessageItemBody>
          ) : null}
        </>
      )}
    </MessageItem>
  );
}
