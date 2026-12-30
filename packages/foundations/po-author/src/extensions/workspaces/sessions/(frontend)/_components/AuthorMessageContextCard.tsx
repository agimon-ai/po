import type { MessageContextCardRenderProps } from '@agimon-ai/po-core/web';
import { useT } from '@agimon-ai/po-core/web';
import { StatusBadge, type StatusTone } from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import { api } from '../../../../../../generated/client';
import type { AuthorAnnotationViewStatus, AuthorCaptureView } from '../../../../../types/authorApi';
import { annotationStatusLabel, captureFileName } from '../_lib/authorAnnotationStatus';
import { authorFrontendLogger as authorLogger } from '../_lib/authorLogger';
import { authorMessageContextItems, type AuthorMessageContextItem } from '../_lib/authorMessageContext';

const STATUS_TONES: Record<AuthorAnnotationViewStatus, StatusTone> = {
  open: 'neutral',
  addressed: 'ok',
  unclear: 'running',
  impossible: 'error',
};
/** The ledger only changes when a capture is sent or resolved, so a slow poll is enough. */
const POLL_MS = 4000;

export interface AuthorMessageContextCardViewProps {
  items: readonly AuthorMessageContextItem[];
  /** Opens the first document in Author; without it the card is display only. */
  onOpen?: () => void;
}

/** Presentation only: one block per captured document, with live status chips once the ledger matches. */
export function AuthorMessageContextCardView({ items, onOpen }: AuthorMessageContextCardViewProps) {
  const t = useT();
  const body = (
    <div className="flex min-w-0 flex-col gap-3">
      {items.map((item, index) => {
        const total = item.annotations.length;
        return (
          <section
            key={`${item.path}\n${String(index)}`}
            data-testid="author-message-context"
            className="min-w-0 space-y-2"
          >
            <header className="flex items-baseline justify-between gap-3">
              <p className="truncate text-sm font-semibold text-po-hi" title={item.path}>
                {captureFileName(item.path)}
              </p>
              <span className="shrink-0 rounded-full border border-po-border-soft px-2 text-xs text-po-dim">
                {total === 1
                  ? t('author.ui.annotationCountOne', '{count} annotation', { count: total })
                  : t('author.ui.annotationCountMany', '{count} annotations', { count: total })}
              </span>
            </header>
            {item.capture === undefined ? (
              <p className="text-sm text-po-dim">
                {total === 1
                  ? t('author.ui.notesSentOne', '{count} note sent', { count: total })
                  : t('author.ui.notesSentMany', '{count} notes sent', { count: total })}
              </p>
            ) : (
              <ul className="flex flex-wrap gap-1">
                {item.capture.annotations.map((annotation) => (
                  <li key={annotation.regionId}>
                    <StatusBadge tone={STATUS_TONES[annotation.status]} size="xs">
                      {`(${String(annotation.ordinal)}) ${annotationStatusLabel(annotation.status, t)}`}
                    </StatusBadge>
                  </li>
                ))}
              </ul>
            )}
            {item.annotations[0] === undefined ? null : (
              <p className="line-clamp-2 text-sm leading-relaxed text-po-text">
                <span className="text-po-dim">({item.annotations[0].ordinal})</span> {item.annotations[0].comment}
              </p>
            )}
          </section>
        );
      })}
    </div>
  );
  const frame = 'block w-full rounded-md border border-po-border-soft bg-po-panel p-3 text-left';
  return onOpen === undefined ? (
    <div className={frame}>{body}</div>
  ) : (
    <button
      type="button"
      onClick={onOpen}
      aria-label={t('author.ui.openInAuthor', 'Open in Author')}
      className={`${frame} hover:border-po-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-po-green/70 [@media(hover:none)]:min-h-11`}
    >
      {body}
    </button>
  );
}

/** The message-context-card slot component: parses the sent body, then hydrates status from the ledger. */
// The host stack owns the tap and calls the contribution's open, so the slot card itself stays display only.
export function AuthorMessageContextCard({ context }: MessageContextCardRenderProps) {
  const captures = useAuthorLedger(context.sessionId);
  return <AuthorMessageContextCardView items={authorMessageContextItems(context.body, captures)} />;
}

function useAuthorLedger(sessionId: string): readonly AuthorCaptureView[] {
  const [captures, setCaptures] = useState<readonly AuthorCaptureView[]>([]);
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const result = await api.session(sessionId).annotations({ signal: controller.signal });
        if (!controller.signal.aborted && result.ok) setCaptures(result.data.captures);
      } catch (error) {
        // Calm fallback: no live status, so the card shows "N notes sent".
        if (!controller.signal.aborted) {
          authorLogger.warn('Author annotation status is unavailable.', error);
          setCaptures([]);
        }
      }
    };
    void load();
    const timer = setInterval(() => void load(), POLL_MS);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [sessionId]);
  return captures;
}
