import { useT } from '@agimon-ai/po-core/web';
import { Dialog, DialogContent, DialogHeader, DialogTitle, Spinner } from '@agimon-ai/po-web-components';

import { abbreviateCwd } from '../../lib/sessionSummary';
import { useActiveSessionMeta } from '../../stores/sessionsStore';

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="shrink-0 text-sm text-po-dim">{label}</span>
      <span className="truncate text-sm text-po-text">{value}</span>
    </div>
  );
}

/** Shown when the focused session refuses this browser connection. */
export function RefusedCard() {
  const t = useT();
  const meta = useActiveSessionMeta();
  if (meta === null || meta.attach !== 'refused') return null;

  return (
    <Dialog open>
      <DialogContent
        width="lg"
        data-testid="refused-card"
        aria-describedby={undefined}
        className="w-[520px] border-po-red/50"
        onEscapeKeyDown={(event) => event.preventDefault()}
        onPointerDownOutside={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
      >
        <DialogHeader className="border-po-red/40 bg-po-red/10">
          <DialogTitle data-testid="refused-title" className="text-po-red">
            {t('webDashboard.refused.title', 'session already attached')}
          </DialogTitle>
          <Spinner className="text-po-red/70" />
        </DialogHeader>
        <div className="flex flex-col gap-3 px-4 py-4">
          <p className="text-sm leading-relaxed text-po-text">
            {t(
              'webDashboard.refused.body',
              'This session is already controlled by another browser connection. Po keeps retrying in the background.',
            )}
          </p>
          <div className="flex flex-col gap-1.5 rounded border border-po-border bg-po-deep px-3 py-2.5">
            <Detail label={t('webDashboard.refused.reason', 'reason')} value={meta.reason || 'attach_error'} />
            <Detail label="cwd" value={abbreviateCwd(meta.summary.cwd)} />
            <Detail
              label={t('webDashboard.refused.retry', 'retry')}
              value={t('webDashboard.refused.retryValue', 'automatic, with backoff')}
            />
          </div>
          <p data-testid="refused-hint" className="text-sm text-po-dim">
            {t(
              'webDashboard.refused.hint',
              'close the other browser connection and this one takes over on the next attempt.',
            )}
          </p>
        </div>
      </DialogContent>
    </Dialog>
  );
}
