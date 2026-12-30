import { useT } from '@agimon-ai/po-core/web';
import { Button, RefreshIcon } from '@agimon-ai/po-web-components';

import { reviveSession } from '../../lib/hubApi';
import { abbreviateCwd } from '../../lib/sessionSummary';
import { useDashboardState } from '../../stores/dashboardStateStore';
import type { SessionMeta } from '../../stores/sessionsStore';

/** The prompt-area gate for a recorded session with no runtime behind it. */
export function DormantPanel({ meta }: { meta: SessionMeta }) {
  const t = useT();
  const [waking, setWaking, wakingState] = useDashboardState(`dormant/${meta.summary.id}/waking`, false);
  const [error, setError] = useDashboardState(`dormant/${meta.summary.id}/error`, '');
  const summary = meta.summary;

  const wake = async (): Promise<void> => {
    if (wakingState.state) return;
    setWaking(true);
    setError('');
    const result = await reviveSession(summary.id);
    setWaking(false);
    if ('error' in result) setError(result.error);
  };

  return (
    <div
      data-testid="dormant-session"
      className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-po-border bg-po-panel px-4 py-3.5 shadow-sm"
    >
      <div className="min-w-0">
        <p className="text-base font-semibold text-po-hi">
          {t('webDashboard.session.sessionStopped', 'Session stopped')}
        </p>
        <p className="mt-0.5 text-sm leading-relaxed text-po-dim">
          {t(
            'webDashboard.session.dormantDescription',
            'Review the conversation above, then wake to continue. History is on disk in {cwd}.',
            { cwd: abbreviateCwd(summary.cwd) },
          )}
        </p>
        {error ? (
          <p role="alert" data-testid="dormant-error" className="mt-1 text-sm break-words text-po-red">
            {error}
          </p>
        ) : null}
      </div>
      <Button
        variant="primary"
        size="lg"
        className="gap-2"
        data-testid="dormant-wake"
        disabled={waking}
        onClick={() => {
          void wake();
        }}
      >
        <RefreshIcon className="size-4" />
        {waking ? t('webDashboard.session.waking', 'Waking…') : t('webDashboard.session.wakeSession', 'Wake session')}
      </Button>
    </div>
  );
}
