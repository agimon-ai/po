import { useT } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import type { MouseEvent } from 'react';

/**
 * The one Stop control every runner surface shares, so its wording, states
 * and accessible name never drift between the dock, the panels and the chat.
 *
 * Precedence: a pending stop wins (disabled, the runner reports its own
 * exit), then a stop that failed (offer it again), then plain Stop.
 */
export function RunnerStopButton({
  name,
  stopping,
  failed = false,
  onStop,
  size = 'sm',
  className,
  'data-testid': testId,
}: {
  name: string;
  stopping: boolean;
  failed?: boolean;
  onStop: () => void;
  size?: 'xs' | 'sm';
  className?: string;
  'data-testid'?: string;
}) {
  const t = useT();
  const retry = !stopping && failed;
  return (
    <Button
      variant="outline"
      size={size}
      disabled={stopping}
      aria-busy={stopping}
      data-testid={testId}
      data-stopping={stopping}
      data-stop-failed={retry}
      aria-label={t('runner.ui.stopRunnerName', 'Stop runner: {name}', { name })}
      title={
        stopping
          ? t('runner.ui.stopRequestedTheRunnerReportsItsOwnExit', 'stop requested; the runner reports its own exit')
          : t('runner.ui.askTheRuntimeToStopThisRunner', 'ask the runtime to stop this runner')
      }
      onClick={(event: MouseEvent) => {
        event.stopPropagation();
        if (!stopping) onStop();
      }}
      {...(className === undefined ? {} : { className })}
    >
      {stopping
        ? t('runner.ui.stoppingLabelProgress', 'Stopping…')
        : retry
          ? t('runner.ui.stopFailedRetryLabel', "Couldn't stop · Try again")
          : t('runner.ui.stopLabel', 'Stop')}
    </Button>
  );
}
