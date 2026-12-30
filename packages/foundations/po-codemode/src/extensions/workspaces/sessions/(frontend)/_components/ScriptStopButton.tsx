import { useT } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import type { MouseEvent } from 'react';

/**
 * The one Stop control for a background script, shared by the dock and the exec card so its wording and
 * accessible name never drift. Calm at rest: stopping is routine, so it never wears the danger colour.
 */
export function ScriptStopButton({
  name,
  stopping,
  retry = false,
  onStop,
  variant = 'outline',
  className,
  'data-testid': testId,
}: {
  name: string;
  stopping: boolean;
  retry?: boolean;
  onStop: () => void;
  variant?: 'outline' | 'ghost';
  className?: string;
  'data-testid'?: string;
}) {
  const t = useT();
  return (
    <Button
      variant={retry ? 'danger-outline' : variant}
      size="xs"
      disabled={stopping}
      aria-busy={stopping}
      data-testid={testId}
      data-stopping={stopping}
      data-retry={retry}
      aria-label={
        retry
          ? t('codemode.ui.retryStopScriptName', 'Retry stopping script: {name}', { name })
          : t('codemode.ui.stopScriptName', 'Stop script: {name}', { name })
      }
      title={
        stopping
          ? t('codemode.ui.stopRequestedTheScriptReportsItsOwnEnd', 'stop requested; the script reports its own end')
          : retry
            ? t('codemode.ui.retryStoppingThisScript', 'retry stopping this background script')
            : t('codemode.ui.stopThisBackgroundScript', 'stop this background script')
      }
      onClick={(event: MouseEvent) => {
        event.stopPropagation();
        if (!stopping) onStop();
      }}
      className={className === undefined ? 'shrink-0 px-1.5' : `shrink-0 px-1.5 ${className}`}
    >
      {stopping
        ? t('codemode.ui.stoppingProgress', 'Stopping…')
        : retry
          ? t('codemode.ui.tryAgainLabel', 'Try again')
          : t('codemode.ui.stopLabel', 'Stop')}
    </Button>
  );
}
