import { useT } from '@agimon-ai/po-core/web';
import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';
import {
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  MessageLines,
  toolTone,
} from '@agimon-ai/po-web-components';

import { renderImageViewerTab } from '../../_components/RenderImages';
import { RenderImagesGrid, RenderImageViewer } from '../../_components/RenderImagesView';
import { designToolView } from '../_lib/designToolView';

/**
 * A `design.*` call an exec script made. The header names the member and the story; opened, it shows the
 * screenshots as the Activity grid does (each opens the saved render, or the picture itself when none was
 * kept) and the call's text.
 */
export function DesignToolCard(props: ToolMessageRenderProps) {
  const t = useT();
  const { args, result, running, isError, sessionId } = props;
  const view = designToolView(args, result, t);
  const shots = view.tiles.length;
  return (
    <MessageItem tone={toolTone({ running, isError })} expandable>
      {({ expanded }) => (
        <>
          {/* no-untranslated-jsx: ignore - the exec member name the developer called */}
          <MessageItemHeader title={`design.${view.member}`}>
            <span data-testid="tool-call-design" className="min-w-0 flex-1 truncate text-po-text">
              {view.summary}
            </span>
            {shots > 0 ? (
              <span className="shrink-0 text-po-faint">
                {shots === 1
                  ? t('styleSystem.ui.renderCountOne', '{count} render', { count: shots })
                  : t('styleSystem.ui.renderCount', '{count} renders', { count: shots })}
              </span>
            ) : null}
          </MessageItemHeader>
          {expanded ? (
            <MessageItemBody data-testid="tool-result-design" className="flex flex-col gap-2">
              {running ? (
                <MessageItemStatus tone="running">{t('styleSystem.ui.rendering', 'rendering')}</MessageItemStatus>
              ) : null}
              {shots > 0 || running ? (
                <RenderImagesGrid
                  images={view.tiles}
                  state={shots > 0 ? 'ready' : 'loading'}
                  onOpen={(id) => {
                    const tile = view.tiles.find((item) => item.id === id);
                    if (!tile || sessionId === null) return;
                    props.openTransientTab(
                      tile.artifact
                        ? renderImageViewerTab(sessionId, tile.artifact)
                        : {
                            id: `design-${props.toolCallId}-${tile.id}`,
                            label: tile.label,
                            panel: () => <RenderImageViewer image={tile} state="ready" />,
                          },
                    );
                  }}
                />
              ) : null}
              {view.warnings.length > 0 ? (
                <MessageLines lines={view.warnings.map((text) => ({ text, tone: 'warning' as const }))} />
              ) : null}
              {view.lines.length > 0 ? (
                <pre className="max-h-72 overflow-auto font-mono text-sm break-words whitespace-pre-wrap text-po-dim">
                  {view.lines.join('\n')}
                </pre>
              ) : null}
            </MessageItemBody>
          ) : null}
        </>
      )}
    </MessageItem>
  );
}
