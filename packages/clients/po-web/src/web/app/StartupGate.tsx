import { useT } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import { type ReactNode, useEffect, useState } from 'react';

import { clientLogger } from '../lib/clientLogger';

export interface ConnectionStatusProps {
  readonly status: 'loading' | 'error';
  readonly onRetry?: () => void;
  readonly showPairLink?: boolean;
}

export function ConnectionStatus({ status, onRetry, showPairLink = true }: ConnectionStatusProps) {
  const t = useT();
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 bg-po-bg p-5 text-base text-po-text">
      {status === 'loading' ? (
        <output data-testid="connection-loading" className="text-po-dim">
          {t('web.connection.loading', 'Connecting to Po…')}
        </output>
      ) : (
        <>
          <p role="alert" data-testid="connection-error">
            {t('web.connection.error', 'Could not establish a connection to Po. Reload or sign in again.')}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-4">
            {onRetry ? (
              <Button variant="outline" onClick={onRetry}>
                {t('web.connection.retry', 'Try again')}
              </Button>
            ) : null}
            <Button variant="outline" onClick={() => location.reload()}>
              {t('web.connection.reload', 'Reload')}
            </Button>
            {showPairLink ? (
              <a href="/pair" className="text-po-blue underline">
                {t('web.connection.pairAgain', 'Sign in or pair again')}
              </a>
            ) : null}
          </div>
        </>
      )}
    </div>
  );
}

export interface StartupGateProps {
  readonly initialize: () => Promise<unknown>;
  readonly children: ReactNode;
}

/** Keeps the application tree unmounted until client identity initialization succeeds. */
export function StartupGate({ initialize, children }: StartupGateProps) {
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void initialize().then(
      () => {
        if (!cancelled) setState('ready');
      },
      (error: unknown) => {
        clientLogger.error('Client identity startup failed.', error);
        if (!cancelled) setState('error');
      },
    );
    return () => {
      cancelled = true;
    };
  }, [initialize, attempt]);

  if (state !== 'ready') {
    return (
      <ConnectionStatus
        status={state}
        onRetry={
          state === 'error'
            ? () => {
                setState('loading');
                setAttempt((value) => value + 1);
              }
            : undefined
        }
        showPairLink={false}
      />
    );
  }

  return children;
}
