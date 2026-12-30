import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  Button,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  resultTextLines,
  toolTone,
} from '@agimon-ai/po-web-components';

import { artifactMoveDetails, artifactMoveSummary } from '../_lib/artifactMoveActivity';

/** The artifacts_move_to_space tool's timeline item, also drawn for the same move recorded inside an exec. A settled move shows its reference and opens it in Space; a failure says so without the raw error, which can carry local paths. */
export function ArtifactMoveToolMessage({
  args,
  result,
  output,
  running,
  isError,
  toolName,
  openPage,
}: ToolMessageRenderProps) {
  const t = useT();
  const settled = !running && !isError;
  const { reference, partial } = settled ? artifactMoveDetails(result) : { reference: undefined, partial: false };
  // Results recorded before details existed keep their text and get no action.
  const lines = isError || reference !== undefined ? [] : resultTextLines(result, output);
  return (
    <MessageItem
      tone={toolTone({ running, isError })}
      expandable={isError || reference !== undefined || lines.length > 0}
    >
      {({ expanded }) => (
        <>
          <MessageItemHeader title={t('artifact.ui.moveCard', 'Move to space')}>
            <span data-testid="tool-call-artifacts_move_to_space" className="min-w-0 flex-1 truncate text-po-text">
              {artifactMoveSummary(toolName, args, t)}
            </span>
          </MessageItemHeader>
          {expanded ? (
            <MessageItemBody data-testid="tool-result-artifacts_move_to_space" className="flex flex-col gap-1">
              {running ? (
                <MessageItemStatus tone="running">{t('artifact.ui.working', 'working')}</MessageItemStatus>
              ) : null}
              {isError ? (
                <span className="text-po-red">{t('artifact.ui.moveCardFailed', "Po couldn't move this file.")}</span>
              ) : null}
              {reference !== undefined ? (
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 break-all font-mono text-po-dim">
                    {reference}
                    {partial ? t('artifact.ui.copyKept', ' (session copy kept)') : ''}
                  </span>
                  {openPage ? (
                    <Button variant="ghost" size="sm" onClick={() => openPage('space', reference)}>
                      {t('artifact.ui.openInSpace', 'Open in Space')}
                    </Button>
                  ) : null}
                </div>
              ) : null}
              {lines.map((line, index) => (
                <span key={`${String(index)}-${line}`} className="whitespace-pre-wrap break-words text-po-dim">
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
