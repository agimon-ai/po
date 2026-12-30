import { useT } from '@agimon-ai/po-core/web';
import type { ReactNode } from 'react';

import { filePreviewMode, type FileTextPreview } from '../lib/files';
import type { MarkdownMediaReview } from '../lib/markdownMedia';
import { Breadcrumb } from './Breadcrumb';
import { CodeEditor } from './CodeEditor';
import { EmptyState } from './EmptyState';
import { Markdown } from './Markdown';

export interface FilePreviewProps {
  path: string;
  /** Names where the file lives, such as "Artifact" or "Personal". */
  source: string;
  preview?: FileTextPreview;
  /** A failed read: shown as the shared failure state, with Try again when `onRetry` is given. */
  error?: string;
  onRetry?: () => void;
  /** Keeps a failure on screen with its Try again busy while the retry runs. */
  retrying?: boolean;
  /** Shown instead of the preview, such as an EmptyState for a folder, a missing file or a failed read. */
  status?: ReactNode;
  /** Rendered for media files; the owner fetches the bytes. */
  media?: ReactNode;
  actions?: ReactNode;
  loadImage?: (path: string) => Promise<{ url: string; dispose: () => void; path?: string }>;
  /** How the opened picture's provenance names this document to a reviewer. */
  documentPath?: string;
  renderMediaReview?: MarkdownMediaReview;
}

/** One file's bounded preview: markdown, sandboxed HTML, code, text, or the owner's media view. */
export function FilePreview({
  path,
  source,
  preview,
  error,
  onRetry,
  retrying,
  status,
  media,
  actions,
  loadImage,
  documentPath,
  renderMediaReview,
}: FilePreviewProps) {
  const t = useT();
  const mode = filePreviewMode(path);
  /** A ready HTML page fills the whole tab instead of sitting in a padded, scrolling box. */
  const fullHeightHtml = mode === 'html' && !status && !error && preview !== undefined && !preview.unavailable;
  return (
    <div
      data-testid="file-preview"
      data-file-path={path}
      className="flex min-h-0 flex-1 flex-col bg-po-bg text-po-text"
    >
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-po-border px-4 py-3">
        <Breadcrumb path={path} className="min-w-0 flex-1" />
        {actions}
        <span className="text-sm text-po-dim">{source}</span>
      </header>
      <div
        className={fullHeightHtml ? 'flex min-h-0 flex-1 flex-col overflow-hidden' : 'min-h-0 flex-1 overflow-auto p-4'}
      >
        {status ? (
          status
        ) : error ? (
          <EmptyState
            tone="error"
            title={t('webComponents.filePreview.failed', "Couldn't load this file")}
            description={error}
            action={
              onRetry
                ? { label: t('webComponents.filePreview.retry', 'Try again'), onAction: onRetry, loading: retrying }
                : undefined
            }
          />
        ) : !preview ? (
          <output className="text-sm text-po-dim">
            {t('webComponents.filePreview.reading', 'Reading this file...')}
          </output>
        ) : mode === 'media' ? (
          media
        ) : preview.unavailable ? (
          <p className="text-sm text-po-dim">
            {preview.reason ?? t('webComponents.filePreview.unavailable', 'This file cannot be previewed.')}
          </p>
        ) : mode === 'markdown' ? (
          <Markdown
            text={preview.content}
            loadImage={loadImage}
            documentPath={documentPath}
            renderMediaReview={renderMediaReview}
          />
        ) : mode === 'html' ? (
          <iframe
            title={path}
            sandbox=""
            srcDoc={preview.content}
            className="h-full min-h-96 w-full flex-1 border-0 bg-po-panel"
          />
        ) : mode === 'code' ? (
          <CodeEditor
            value={preview.content}
            path={path}
            readOnly
            className="min-h-64 rounded-md border border-po-border"
          />
        ) : (
          <pre className="whitespace-pre-wrap break-words font-mono text-sm text-po-text">{preview.content}</pre>
        )}
      </div>
    </div>
  );
}
