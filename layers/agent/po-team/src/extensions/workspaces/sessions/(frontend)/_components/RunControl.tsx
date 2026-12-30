import { useT } from '@agimon-ai/po-core/web';
import type { t as translate } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import { type MouseEvent as ReactMouseEvent, useEffect, useRef, useState } from 'react';

import type { SubagentRun } from '../../../../../types/webSubagents';
import { agentRunLabel, formatRunDuration } from '../_lib/format';
import { dismissRun, isTerminalRun, requestRunStop } from '../_lib/subagentsStore';

export { RUN_BADGE } from '../_lib/format';

/** How long the run has been going, or took; the clock only matters while it is active. */
export function elapsedRun(run: SubagentRun, now: number, t?: typeof translate): string {
  const end = run.endedAt ?? (run.state === 'running' || run.state === 'queued' ? now : run.lastUpdate);
  return formatRunDuration(Math.max(0, end - run.startedAt), t);
}

/** Duration-only clock. The text node ages without rendering its owning panel. */
export function RunElapsed({ run }: { run: SubagentRun }) {
  const t = useT();
  const ref = useRef<HTMLSpanElement>(null);
  const [mountedAt] = useState(Date.now);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = (): void => {
      const node = ref.current?.firstChild;
      const now = Date.now();
      if (node) node.nodeValue = elapsedRun(run, now, t);
      if (!isTerminalRun(run) && run.endedAt === undefined)
        timer = setTimeout(tick, 60_000 - (Math.max(0, now - run.startedAt) % 60_000));
    };
    tick();
    return () => clearTimeout(timer);
  }, [run, t]);
  return <span ref={ref}>{elapsedRun(run, mountedAt, t)}</span>;
}

/**
 * The one control a run offers: stop while it is active, clear once it is
 * not. Stop is a request the runtime acknowledges in its own time, so the
 * button reads "stopping" until the run's own status says otherwise; a
 * refused request says why next to the button.
 */
export function RunControl({
  sessionId,
  run,
  stopping,
  shortId,
  initialConfirm = false,
}: {
  initialConfirm?: boolean;
  shortId?: string;
  sessionId: string;
  run: SubagentRun;
  stopping: boolean;
}) {
  const t = useT();
  const [confirming, confirm] = useState<string | undefined>(initialConfirm ? run.runId : undefined);
  const [error, setError] = useState<string | undefined>();
  const act = (event: ReactMouseEvent, action: () => void): void => {
    event.stopPropagation();
    action();
  };
  const stop = (): void => {
    if (confirming !== run.runId) {
      confirm(run.runId);
      return;
    }
    confirm(undefined);
    setError(undefined);
    requestRunStop(sessionId, run.runId).catch((cause: unknown) =>
      setError(cause instanceof Error ? cause.message : String(cause)),
    );
  };
  if (isTerminalRun(run)) {
    return (
      <Button
        variant="outline"
        size="xs"
        data-testid={`run-clear-${run.runId}`}
        title={t('team.ui.clearThisRunFromTheGrid', 'Clear this run from the grid')}
        onClick={(event) => act(event, () => dismissRun(sessionId, run.runId))}
      >
        {t('team.ui.clear', 'Clear')}
      </Button>
    );
  }
  return (
    <>
      {confirming ? (
        <Button
          data-stop-cancel="true"
          variant="outline"
          size="xs"
          onClick={(event) => act(event, () => confirm(undefined))}
        >
          {t('team.ui.cancel', 'Cancel')}
        </Button>
      ) : null}
      {error ? (
        <span
          role="alert"
          data-testid={`run-stop-error-${run.runId}`}
          title={error}
          className="min-w-0 truncate text-sm text-po-red"
        >
          {error}
        </span>
      ) : null}
      <Button
        variant={stopping ? 'outline' : 'danger-outline'}
        size="xs"
        data-testid={`run-stop-${run.runId}`}
        data-stop-action={confirming ? undefined : 'true'}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && confirming) {
            e.stopPropagation();
            confirm(undefined);
          }
        }}
        data-stopping={stopping}
        loading={stopping}
        disabled={stopping}
        title={
          stopping
            ? t(
                'team.ui.stopRequestedTheRunReportsItsOwnFinalState',
                'Stop requested; the run reports its own final state',
              )
            : t('team.ui.askTheRuntimeToStopThisRun', 'Ask the runtime to stop this run')
        }
        onClick={(event) => act(event, stop)}
      >
        {stopping
          ? t('team.ui.stopping', 'Stopping…')
          : confirming
            ? t('team.ui.control.confirm', 'Stop {name}?', { name: agentRunLabel(run) + ' ' + (shortId ?? run.runId) })
            : t('team.ui.stop', 'Stop')}
      </Button>
    </>
  );
}
