import { useT } from '@agimon-ai/po-core/web';
import { AlertIcon, Button, RefreshIcon } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';

import { compactionCue, failureCue, type SettingsChange, switchDismissLabel } from '../lib/switchCue';
import { sessionsStore } from '../stores/sessionsStore';
import { dismissSettingsSwitch, retrySettingsSwitch, sessionStoreFor } from '../stores/sessionStore';

export interface NoticeProps {
  change: SettingsChange;
  onSkip?: () => void;
  onRetry?: () => void;
  onDismiss?: () => void;
  busy?: boolean;
  offline?: boolean;
  heldCount?: number;
}

export function RecoveryActions({ change, onSkip, onRetry, onDismiss, busy, offline, heldCount }: NoticeProps) {
  const t = useT();
  if (change.phase !== 'failed' || change.resolution) return null;
  const compact = change.compactionFailed;
  const canSkip = compact && change.retryable && change.canSkipCompaction && onSkip;
  const disabled = busy || offline;
  const button = 'h-auto min-h-11 max-w-full whitespace-normal break-words py-2 text-base';
  const actions = (
    <>
      {change.retryable && onRetry ? (
        <Button
          variant={compact ? 'success' : 'outline'}
          disabled={disabled}
          className={compact ? button : 'min-h-11'}
          onClick={onRetry}
        >
          {compact ? (
            <>
              <RefreshIcon aria-hidden className="size-4" />
              {t('sessionSwitch.retryCompaction', 'Retry compaction')}
            </>
          ) : (
            t('sessionSwitch.retry', 'Retry')
          )}
        </Button>
      ) : null}
      {canSkip ? (
        <Button variant="outline" className={button} disabled={disabled} onClick={onSkip}>
          {t('sessionSwitch.skipCompaction', 'Switch without compacting')}
        </Button>
      ) : null}
      {change.held && onDismiss ? (
        <Button
          variant={compact ? 'ghost' : 'outline'}
          disabled={disabled}
          className={compact ? button : 'min-h-11 max-w-full whitespace-normal break-words'}
          onClick={onDismiss}
        >
          {heldCount === 0 ? t('sessionSwitch.keepCurrent', 'Keep current settings') : switchDismissLabel(change, t)}
        </Button>
      ) : null}
    </>
  );
  const { title, detail } = compact ? compactionCue(change, t, heldCount) : failureCue(change, t, heldCount);
  return (
    <div className="w-full min-w-0 rounded-lg border border-po-border p-4 text-base break-words text-po-text">
      <div role="status" aria-live="polite" className="space-y-2">
        <p className="flex items-start gap-2 text-lg font-semibold text-po-hi">
          <AlertIcon aria-hidden className="mt-0.5 size-5 shrink-0 text-po-yellow" />
          <span className="min-w-0">{title}</span>
        </p>
        <p>{detail}</p>
        {canSkip ? (
          <>
            <p className="pt-1">{t('sessionSwitch.fits', 'The conversation fits as it is.')}</p>
            <p className="flex items-start gap-2 text-po-yellow">
              <AlertIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
              {t('sessionSwitch.cost', 'Skipping compaction may use more tokens and cost more.')}
            </p>
          </>
        ) : null}
      </div>
      <div className="mt-4 flex flex-wrap gap-2 empty:mt-0">{actions}</div>
    </div>
  );
}

export function useRecovery(sessionId: string) {
  const store = sessionStoreFor(sessionId);
  const client = useStore(store, (state) => state.settingClient);
  const entries = useStore(store, (state) => state.entries);
  const meta = useStore(sessionsStore, (state) => state.byId[sessionId]);
  const offline = meta?.attach === 'offline' || client?.connected === false;
  const busy = !!client?.pending.recovery;
  const queued = entries.filter((entry) => entry.kind === 'queued');
  const heldCount =
    useStore(store, (state) => state.lifecycle?.heldMessageCount) ??
    queued.filter((entry) => entry.disposition !== 'handoff').length;
  const permitted = meta?.canInteract === true;
  return {
    client,
    queued,
    permitted,
    offline,
    busy,
    heldCount,
    actions: (change: SettingsChange) => ({
      change,
      heldCount,
      busy,
      offline,
      onSkip: permitted ? () => retrySettingsSwitch(sessionId, change.id, true) : undefined,
      onRetry: permitted ? () => retrySettingsSwitch(sessionId, change.id) : undefined,
      onDismiss: permitted ? () => void dismissSettingsSwitch(sessionId, change.id) : undefined,
    }),
  };
}

export function SheetRecovery({ sessionId, change }: { sessionId: string; change: SettingsChange }) {
  const { actions, client } = useRecovery(sessionId);
  return (
    <div className="flex flex-wrap items-center gap-2 px-5 py-2">
      <RecoveryActions {...actions(change)} />
      {client?.errors.recovery ? (
        <p role="status" className="text-sm text-po-dim">
          {client.errors.recovery}
        </p>
      ) : null}
    </div>
  );
}
