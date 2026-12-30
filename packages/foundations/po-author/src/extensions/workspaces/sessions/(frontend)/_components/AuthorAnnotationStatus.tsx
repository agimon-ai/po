import { useT } from '@agimon-ai/po-core/web';
import { StatusBadge, type StatusTone } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import type { AuthorAnnotationViewStatus, AuthorCaptureView } from '../../../../../types/authorApi';
import {
  annotationDetail,
  annotationStatusLabel,
  captureFileName,
  captureSummary,
} from '../_lib/authorAnnotationStatus';

const STATUS_TONES: Record<AuthorAnnotationViewStatus, StatusTone> = {
  open: 'neutral',
  addressed: 'ok',
  unclear: 'running',
  impossible: 'error',
};

export interface AuthorAnnotationStatusProps {
  captures: readonly AuthorCaptureView[];
  /** Set when the ledger could not be read; the list is then hidden. */
  error?: string;
  /** Region whose note starts revealed; stories use it to show the pressed state. */
  initialExpanded?: string;
}

/** Presentation only: per-capture summary and one status chip per annotation, the note on hover or press. */
export function AuthorAnnotationStatus({ captures, error, initialExpanded }: AuthorAnnotationStatusProps) {
  const t = useT();
  const [expanded, setExpanded] = useState<string | undefined>(initialExpanded);
  return (
    <section
      data-testid="author-annotation-status"
      aria-label={t('author.ui.annotationStatus', 'Annotation status')}
      className="space-y-3"
    >
      <h3 className="text-base font-semibold text-po-hi">{t('author.ui.annotationStatus', 'Annotation status')}</h3>
      {error !== undefined ? (
        <p role="alert" className="text-sm leading-relaxed text-po-red">
          {error}
        </p>
      ) : captures.length === 0 ? (
        <p className="text-sm leading-relaxed text-po-dim">
          {t('author.ui.noAnnotationsSentYet', 'No annotations sent yet.')}
        </p>
      ) : (
        <ol className="space-y-3">
          {captures.map((capture) => (
            <li
              key={capture.captureId}
              data-testid="author-capture-status"
              className="space-y-2 rounded-md border border-po-border-soft bg-po-panel p-3"
            >
              <header className="flex items-baseline justify-between gap-3">
                <p className="truncate text-sm font-semibold text-po-hi" title={capture.path}>
                  {captureFileName(capture.path)}
                </p>
                <p className="shrink-0 text-sm text-po-dim">{captureSummary(capture, t)}</p>
              </header>
              <ol className="space-y-2">
                {capture.annotations.map((annotation) => {
                  const key = `${capture.captureId}\n${annotation.regionId}`;
                  const open = expanded === key || expanded === annotation.regionId;
                  const detail = annotationDetail(annotation, t);
                  return (
                    <li key={annotation.regionId} className="space-y-1">
                      <div className="flex items-start gap-2">
                        <button
                          type="button"
                          title={detail}
                          aria-expanded={open}
                          onClick={() => setExpanded(open ? undefined : key)}
                          className="shrink-0 rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-po-green/70"
                        >
                          <StatusBadge tone={STATUS_TONES[annotation.status]} size="xs">
                            {annotationStatusLabel(annotation.status, t)}
                          </StatusBadge>
                        </button>
                        <p className="min-w-0 text-sm leading-relaxed text-po-text">
                          <span className="text-po-dim">({annotation.ordinal})</span> {annotation.comment}
                        </p>
                      </div>
                      {open ? (
                        <p className="ml-1 border-l border-po-border-soft pl-2 text-sm leading-relaxed text-po-dim">
                          {detail}
                        </p>
                      ) : null}
                    </li>
                  );
                })}
              </ol>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
