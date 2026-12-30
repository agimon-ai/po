import { useT } from '@agimon-ai/po-core/web';
import { SparklesIcon, StatusBadge, type StatusTone } from '@agimon-ai/po-web-components';

import { anchorLabel, documentName, progressLabel, requestInstruction } from '../../_lib/authorRequestPresentation';
import type { AuthorRequestRecord } from '../../_lib/authorViewportTypes';

// Jade is Po's own progress and applied work; red is kept for a request that really failed.
const STATUS_STYLES: Record<AuthorRequestRecord['status'], string> = {
  REQUESTED: 'border-po-border-soft bg-po-bg text-po-dim',
  CHANGING: 'border-po-edge-green bg-po-tint-green text-po-green',
  CHANGED: 'border-po-edge-green bg-po-tint-green text-po-green',
  COMPLETE: 'border-po-edge-green bg-po-tint-green text-po-green',
  FAILED: 'border-po-edge-red bg-po-tint-red text-po-red',
  CANCELLED: 'border-po-border-soft bg-po-bg text-po-dim',
  UNTRACKED: 'border-po-border-soft bg-po-bg text-po-dim',
};

const STATUS_TONES: Record<AuthorRequestRecord['status'], StatusTone> = {
  REQUESTED: 'neutral',
  CHANGING: 'ok',
  CHANGED: 'ok',
  COMPLETE: 'ok',
  FAILED: 'error',
  CANCELLED: 'neutral',
  UNTRACKED: 'neutral',
};

function RequestRecord({ request, prominent = false }: { request: AuthorRequestRecord; prominent?: boolean }) {
  const t = useT();
  const instruction = requestInstruction(request.requestText);
  return (
    <article
      data-testid={prominent ? 'author-active-request' : undefined}
      className="space-y-3 rounded-md border border-po-border-soft bg-po-panel p-3"
    >
      <header className="flex gap-3 border-b border-po-border-soft pb-3">
        <SparklesIcon aria-hidden="true" className="mt-1 size-4 shrink-0 text-po-green" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-base font-semibold text-po-hi">{documentName(request.documentPath)}</p>
          <StatusBadge tone={STATUS_TONES[request.status]} className="mt-2 whitespace-normal">
            {progressLabel(request, t)}
          </StatusBadge>
        </div>
      </header>

      <section
        aria-label={t('author.ui.requestLocations', 'Request locations')}
        className="rounded-md border border-po-border-soft bg-po-bg p-3"
      >
        <ol className="space-y-3">
          {request.regions.map((region, index) => (
            <li key={region.id} className="space-y-2">
              <p className="text-sm font-medium text-po-magenta">
                {t('author.ui.whereNumber', 'Where \u00b7 {number}', {
                  number: request.regions.length > 1 ? `${index + 1} · ` : '',
                })}
                {documentName(request.documentPath)} /{' '}
                {t('author.ui.anchorRev', '{anchor} \u00b7 rev {revision}', {
                  anchor: anchorLabel(region.anchor, t),
                  revision: request.revision,
                })}
              </p>
              {region.quote ? (
                <blockquote className="line-clamp-3 text-base italic leading-relaxed text-po-text">
                  “{region.quote}”
                </blockquote>
              ) : null}
              <p className="text-base leading-relaxed text-po-dim">{region.comment}</p>
            </li>
          ))}
        </ol>
      </section>

      {/* The badge above already names the status, so this card only adds what Po is doing now. */}
      {request.currentOperation || request.error || request.before !== undefined || request.after !== undefined ? (
        <section
          data-testid={prominent ? 'author-operation-card' : undefined}
          className={`rounded-md border p-3 ${STATUS_STYLES[request.status]}`}
        >
          {request.currentOperation ? (
            <p className="text-base leading-relaxed text-po-hi">{request.currentOperation}</p>
          ) : null}
          {request.error ? <p className="mt-2 text-sm leading-relaxed text-po-red">{request.error}</p> : null}
          {request.before !== undefined || request.after !== undefined ? (
            <details className="mt-2 border-t border-current/20 pt-2 text-base text-po-dim">
              <summary className="cursor-pointer select-none">{t('author.ui.changePreview', 'change preview')}</summary>
              {request.before !== undefined ? (
                <pre className="mt-2 max-h-28 overflow-auto whitespace-pre-wrap break-words font-mono">
                  {' '}
                  {t('author.ui.before', 'before:')} {request.before}
                </pre>
              ) : null}
              {request.after !== undefined ? (
                <pre className="mt-2 max-h-28 overflow-auto whitespace-pre-wrap break-words font-mono">
                  {' '}
                  {t('author.ui.after', 'after:')} {request.after}
                </pre>
              ) : null}
            </details>
          ) : null}
        </section>
      ) : null}

      <section className="space-y-2">
        <p className="text-base font-semibold text-po-hi">
          {t('author.ui.requestHowToChange', 'Request · how to change')}
        </p>
        <div className="rounded-md border border-po-border-soft bg-po-bg p-3">
          <p className="whitespace-pre-wrap text-base leading-relaxed text-po-text">
            {instruction || t('author.ui.noAdditionalInstruction', 'No additional instruction.')}
          </p>
        </div>
      </section>
    </article>
  );
}

export function AuthorRequestLog({ requests }: { requests: readonly AuthorRequestRecord[] }) {
  const t = useT();
  const latest = requests.at(-1);
  const earlier = requests.slice(0, -1).reverse();
  return (
    <section data-testid="author-request-history" className="space-y-3">
      {latest === undefined ? (
        <p className="text-sm leading-relaxed text-po-dim">
          {t('author.ui.noRequestsOrChangesYet', 'No requests or changes yet.')}
        </p>
      ) : (
        <RequestRecord request={latest} prominent />
      )}
      {earlier.length > 0 ? (
        <details className="border-t border-po-border-soft pt-3" data-testid="author-earlier-requests">
          <summary className="cursor-pointer select-none text-base font-medium text-po-dim">
            {t('author.ui.earlierRequests', 'Earlier requests ({count})', { count: earlier.length })}
          </summary>
          <ol className="mt-3 space-y-5">
            {earlier.map((request) => (
              <li key={request.id}>
                <RequestRecord request={request} />
              </li>
            ))}
          </ol>
        </details>
      ) : null}
    </section>
  );
}
