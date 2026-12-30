import { useT } from '@agimon-ai/po-core/web';
import { EmptyState, LoadingState } from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import type { CanvasNodeTypeRenderProps } from '../../../../../types/infiniteCanvas';
import type { BuildStoryPreviewView } from '../../../../../types/previewApi';
import { buildPreview, disposePreview, storyMetadata } from '../_lib/previewApi';
import { isolatedPreviewHtml } from '../_lib/previewFrame';
import { storyCardRequest } from '../_lib/storyCanvas';

/**
 * An Infinite canvas story card body. A saved `ref.capture` shows as the image; otherwise the
 * story builds live and runs in a sandboxed frame that ignores the pointer, so the board still drags.
 */
export function StoryCanvasCard({ node, mediaUrl, sessionId }: CanvasNodeTypeRenderProps) {
  const t = useT();
  const capture = node.ref?.capture;
  const request = storyCardRequest(node);
  const { appPath, storyPath, storyExport } = request ?? {};
  const [preview, setPreview] = useState<BuildStoryPreviewView>();
  const [failure, setFailure] = useState<string>();

  useEffect(() => {
    setPreview(undefined);
    setFailure(undefined);
    if (capture !== undefined || sessionId === undefined || appPath === undefined || storyPath === undefined) return;
    let live = true;
    let handle: string | undefined;
    void (async () => {
      let exportName = storyExport;
      if (exportName === undefined) {
        const read = await storyMetadata(sessionId, { appPath, storyPath });
        if (!read.ok) throw new Error(read.detail);
        const exports = read.metadata.exports;
        exportName = (exports.find((entry) => entry.exportName === 'Playground') ?? exports[0])?.exportName;
        if (exportName === undefined)
          throw new Error(
            t('styleSystem.ui.noStoryExportsWereFoundInThis', 'No story exports were found in this file.'),
          );
      }
      if (!live) return;
      const built = await buildPreview(sessionId, { appPath, storyPath, storyExport: exportName });
      if (!built.ok) throw new Error(built.detail);
      if (!live) return void disposePreview(sessionId, built.preview.handle);
      handle = built.preview.handle;
      setPreview(built.preview);
    })().catch((reason: unknown) => {
      if (live) setFailure(reason instanceof Error ? reason.message : String(reason));
    });
    return () => {
      live = false;
      if (handle !== undefined) void disposePreview(sessionId, handle);
    };
  }, [capture, sessionId, appPath, storyPath, storyExport, t]);

  if (capture !== undefined) {
    return mediaUrl ? (
      <img
        src={mediaUrl}
        alt={node.ref?.storyExport ?? storyPath ?? ''}
        draggable={false}
        className="size-full object-cover"
      />
    ) : (
      <LoadingState className="size-full" label={t('styleSystem.ui.loadingStoryCapture', 'Loading story capture')} />
    );
  }
  if (request === undefined)
    return (
      <EmptyState
        size="panel"
        title={t('styleSystem.ui.storyCardNeedsProject', 'Set ref.projectPath and ref.storyPath to show this story.')}
      />
    );
  if (failure !== undefined)
    return (
      <EmptyState
        size="panel"
        tone="error"
        title={t('styleSystem.ui.thePreviewDidNotBuild', 'The preview did not build.')}
        description={failure}
      />
    );
  if (preview === undefined)
    return <LoadingState className="size-full" label={t('styleSystem.ui.buildingPreviewText', 'Building preview')} />;
  return (
    // White is the browser's page canvas, as in the story preview panel.
    <iframe
      key={preview.handle}
      title={t('styleSystem.ui.storyPreviewTitle', '{story} story preview', { story: preview.storyExport })}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      srcDoc={isolatedPreviewHtml(preview.html)}
      tabIndex={-1}
      className="pointer-events-none size-full border-0 bg-white"
    />
  );
}
