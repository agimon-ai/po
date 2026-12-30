import { useT } from '@agimon-ai/po-core/web';
import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  Breadcrumb,
  Button,
  CodeEditor,
  EmptyState,
  LockIcon,
  Markdown,
  markdownMediaReview,
} from '@agimon-ai/po-web-components';
import type { CodeEditorController } from '@agimon-ai/po-web-components';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { FileEditsPreviewView } from '../../../../../../types/fileEditsApi';
import { loadMarkdownImage, SessionMediaPreview as MediaPreview } from '../../_components/SessionMediaPreview';
import { fetchFilePreview, sessionFileUrl } from '../../_lib/filesApi';
import { fileTabId, previewModeOf } from '../../_lib/fileView';

/**
 * A file the session never changed, opened read-only.
 *
 * The tab a changed file opens is built around its history: a diff, a version
 * list, an editor, a delete. None of that exists for a file the session only
 * read, and offering an edit view over a file this package holds no baseline
 * for would put a save behind a reader who cannot see what they are about to
 * overwrite. So this is one view, the file as it stands, and nothing else.
 *
 * Its content comes from the preview route, which is bounded by the session's
 * working directory rather than by the timeline.
 */

interface FilePreviewPanelProps extends WebPluginSlotProps {
  filePath: string;
  /** The 1-based position a message named, scrolled to and selected once the code shows. */
  reveal?: TransientTab['reveal'];
}

/** The character range of one 1-based line, or of one column on it, clamped to the content. */
export function revealRange(
  content: string,
  reveal: NonNullable<TransientTab['reveal']>,
): { from: number; to: number } {
  const lines = content.split('\n');
  const index = Math.min(Math.max(reveal.line, 1), lines.length) - 1;
  const start = lines.slice(0, index).reduce((offset, line) => offset + line.length + 1, 0);
  const length = lines[index]?.length ?? 0;
  if (reveal.column === undefined) return { from: start, to: start + length };
  const at = start + Math.min(Math.max(reveal.column, 1) - 1, length);
  return { from: at, to: at };
}

/** What one fetch settled on, tagged with the file it was about. */
interface Loaded {
  sessionId: string;
  path: string;
  preview?: FileEditsPreviewView;
  error?: string;
  /** A 403: the route refused the path, a limit to name rather than a failure to retry. */
  denied?: boolean;
  attempt: number;
}

export function FilePreviewPanel(props: FilePreviewPanelProps) {
  const t = useT();
  const { filePath, sessionId, closeTransientTab, reveal } = props;
  const editor = useRef<CodeEditorController>(null);
  // The answer carries the path it answered for, so switching files is a state
  // that does not match rather than a reset the effect has to perform.
  const [loaded, setLoaded] = useState<Loaded | undefined>(undefined);
  // Bumped by Try again; the effect reads the file once more.
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (sessionId === null) return;
    let cancelled = false;
    void fetchFilePreview(sessionId, filePath)
      .then((result) => {
        if (cancelled) return;
        setLoaded(
          result.ok
            ? { sessionId, path: filePath, preview: result.preview, attempt }
            : { sessionId, path: filePath, error: result.error, denied: result.status === 403, attempt },
        );
      })
      .catch((failure: unknown) => {
        if (!cancelled)
          setLoaded({
            sessionId,
            path: filePath,
            error: failure instanceof Error ? failure.message : String(failure),
            attempt,
          });
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, filePath, attempt]);

  const current = loaded?.path === filePath && loaded.sessionId === sessionId ? loaded : undefined;
  const preview = current?.preview;
  const error = current?.error;
  // While a retry runs, the failure stays on screen with its button busy, as the approved Retrying target shows.
  const retrying = current !== undefined && current.attempt !== attempt;
  // Before the answer arrives the path is all there is to name the file by,
  // and the route's own relative path replaces it once it does.
  const relPath = preview?.relPath ?? filePath;
  const working = preview?.working;
  const content = working?.content ?? '';
  const previewMode = previewModeOf(relPath, working?.unavailable === true);
  const loadImage = useCallback((path: string) => loadMarkdownImage(sessionId, relPath, path), [sessionId, relPath]);
  const mediaSrc = sessionId === null ? '' : sessionFileUrl(sessionId, relPath);
  const showsCode = preview !== undefined && previewMode === 'code';
  const revealLine = reveal?.line;
  const revealColumn = reveal?.column;

  useEffect(() => {
    if (!showsCode || revealLine === undefined) return;
    editor.current?.revealAndSelect(revealRange(content, { line: revealLine, column: revealColumn }));
  }, [showsCode, content, revealLine, revealColumn]);

  return (
    <div data-testid="files-preview-panel" className="flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 items-center gap-2 border-b border-po-border px-4 py-2">
        <Breadcrumb path={relPath} data-testid="files-preview-breadcrumb" className="min-w-0 flex-1" />
        <span className="shrink-0 text-sm text-po-dim">{t('fileEdit.ui.unchanged', 'unchanged')}</span>
        <Button
          variant="ghost"
          size="xs"
          data-testid="files-preview-close"
          onClick={() => closeTransientTab(filePreviewTabId(filePath))}
          className="shrink-0 "
        >
          {t('fileEdit.ui.close', 'close')}
        </Button>
      </header>

      {error === undefined ? null : current?.denied ? (
        <EmptyState
          data-testid="files-preview-error"
          icon={<LockIcon />}
          title={t('fileEdit.ui.previewDenied', "This file can't be opened here")}
          description={error}
        />
      ) : (
        <EmptyState
          data-testid="files-preview-error"
          tone="error"
          title={t('fileEdit.ui.previewFailed', "Couldn't load this file")}
          description={error}
          action={{
            label: t('fileEdit.ui.tryAgain', 'Try again'),
            onAction: () => setAttempt((value) => value + 1),
            loading: retrying,
          }}
        />
      )}
      {preview === undefined && error === undefined ? (
        <p data-testid="files-preview-loading" className="px-4 py-3 text-sm text-po-dim">
          {t('fileEdit.ui.readingThisFile', 'reading this file…')}
        </p>
      ) : null}

      {preview === undefined ? null : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <div
            data-testid="files-preview"
            data-mode={previewMode}
            className="flex h-full flex-col gap-2 p-4 text-base text-po-text"
          >
            {previewMode === 'unavailable' ? (
              <p data-testid="files-preview-unavailable" className="text-sm text-po-dim">
                {working?.reason ?? t('fileEdit.ui.thisFileCannotBeShown', 'this file cannot be shown')}
              </p>
            ) : null}
            {previewMode === 'media' || previewMode === 'unavailable' ? (
              <MediaPreview src={mediaSrc} path={relPath} data-testid="files-preview-media" />
            ) : previewMode === 'markdown' ? (
              <Markdown
                text={content}
                loadImage={loadImage}
                documentPath={relPath}
                renderMediaReview={markdownMediaReview(props)}
              />
            ) : previewMode === 'html' ? (
              <iframe
                data-testid="files-preview-html"
                title={relPath}
                sandbox=""
                srcDoc={content}
                className="h-[36rem] w-full rounded border border-po-border bg-po-deep"
              />
            ) : previewMode === 'code' ? (
              <CodeEditor
                data-testid="files-preview-code"
                controllerRef={editor}
                value={content}
                path={relPath}
                readOnly
                className="min-h-[24rem] flex-1 rounded border border-po-border"
              />
            ) : (
              <pre
                data-testid="files-preview-text"
                className="whitespace-pre-wrap break-words font-mono text-sm leading-normal text-po-text"
              >
                {content}
              </pre>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * The id of the read-only tab, kept apart from the changed-file tab's own id:
 * the same file can be read now and changed later, and the two tabs are not
 * the same view of it.
 */
export function filePreviewTabId(filePath: string): string {
  return `${fileTabId(filePath)}-preview`;
}

/** The transient tab an unchanged file opens in; the same file reopens rather than duplicating. */
export function filePreviewTab(filePath: string, reveal?: TransientTab['reveal']): TransientTab {
  return {
    id: filePreviewTabId(filePath),
    label: filePath.split('/').at(-1) ?? filePath,
    panel: (props) => <FilePreviewPanel {...props} filePath={filePath} reveal={reveal} />,
    ...(reveal === undefined ? {} : { reveal }),
  };
}
