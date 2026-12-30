import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  ChevronUpIcon,
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
  RefreshIcon,
  TrashIcon,
} from '@agimon-ai/po-web-components';

import type { QueuedEntry } from '../../lib/sessionModel';
import { useDashboardState } from '../../stores/dashboardStateStore';

export function QueueSheet({
  sessionId,
  count,
  disabled = false,
  entries,
  onClear,
  onDelete,
  onPromote,
  onResume,
  operationId,
  paused = false,
}: {
  sessionId: string | null;
  count: number;
  disabled?: boolean;
  entries: readonly QueuedEntry[];
  onClear: () => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onPromote?: (id: string, operationId?: string) => Promise<void>;
  onResume?: () => Promise<void>;
  operationId?: string;
  paused?: boolean;
}) {
  const t = useT();
  const key = JSON.stringify(['queue', sessionId]);
  const [open, setOpen] = useDashboardState(`${key}/open`, false);
  const [pending, setPending, pendingState] = useDashboardState<string | null>(`${key}/pending`, null);
  const [error, setError] = useDashboardState<string | null>(`${key}/error`, null);
  const [clearAcknowledged, setClearAcknowledged] = useDashboardState(`${key}/cleared`, false);
  const unlisted = Math.max(0, count - entries.length);
  const label =
    count === 1
      ? t('webDashboard.session.queuedCountOne', '{count} queued message', { count: String(count) })
      : t('webDashboard.session.queuedCountOther', '{count} queued messages', { count: String(count) });

  // Automatic delivery closes an empty queue, but explicit actions still need acknowledgement.
  if (count === 0 && pending === null && (open || clearAcknowledged) && (clearAcknowledged || error === null)) {
    setClearAcknowledged(false);
    setOpen(false);
  }

  const act = async (action: string, command: () => Promise<void>): Promise<void> => {
    if (disabled || pendingState.state !== null) return;
    setPending(action);
    setError(null);
    setClearAcknowledged(false);
    try {
      await command();
      if (action === 'clear') setClearAcknowledged(true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setPending(null);
    }
  };
  const actionDisabled = disabled || pending !== null;

  if (count === 0 && !open) return null;

  return (
    <>
      {count > 0 ? (
        <Button
          variant="subtle"
          size="sm"
          data-testid="composer-queued"
          aria-haspopup="dialog"
          aria-expanded={open}
          onClick={() => setOpen(true)}
          className="mb-2 h-7 w-full justify-between rounded-md border border-po-border-soft bg-po-panel/60 px-2.5 text-base font-medium text-po-dim hover:text-po-hi"
        >
          <span className="flex min-w-0 items-center gap-2">
            <RefreshIcon className="h-3 w-3 shrink-0 text-po-cyan" />
            <span className="shrink-0 font-semibold text-po-hi">{label}</span>
            <span className="min-w-0 truncate text-sm font-normal text-po-dim">
              {paused
                ? t('webDashboard.session.queuePausedUntilResumed', 'paused until resumed')
                : t('webDashboard.session.queueWaitingForRun', 'waiting for the current run')}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1 text-sm text-po-dim">
            {t('webDashboard.session.viewQueue', 'view queue')}
            <ChevronUpIcon className="h-3 w-3" />
          </span>
        </Button>
      ) : null}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          width="lg"
          data-testid="queue-sheet"
          aria-describedby={undefined}
          className="top-auto bottom-0 left-1/2 max-h-[min(72dvh,560px)] !w-full !max-w-2xl -translate-x-1/2 translate-y-0 rounded-t-xl rounded-b-none border-b-0 data-[state=open]:animate-none"
        >
          <span aria-hidden className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-po-border" />
          <DialogHeader
            dismissible
            closeLabel={t('webDashboard.session.queueClose', 'close queued messages')}
            className="py-2.5"
          >
            <DialogTitle>{t('webDashboard.session.queueSheetTitle', 'queued messages')}</DialogTitle>
            <span className="text-sm text-po-dim">
              {paused
                ? t('webDashboard.session.queuePaused', 'paused')
                : t('webDashboard.session.queueLabelWaiting', '{label} waiting', { label })}
            </span>
          </DialogHeader>
          <DialogBody className="overflow-y-auto p-2 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
            <ol className="flex flex-col gap-1.5">
              {entries.map((entry, index) => (
                <li
                  key={entry.id}
                  data-testid="queue-sheet-item"
                  className="flex min-w-0 gap-3 rounded-md border border-po-border-soft bg-po-deep px-3 py-2.5"
                >
                  <span className="pt-0.5 text-xs font-semibold text-po-cyan">
                    {String(index + 1).padStart(2, '0')}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="whitespace-pre-wrap break-words text-lg leading-relaxed text-po-text">{entry.text}</p>
                    {entry.images && entry.images.length > 0 ? (
                      <p className="mt-1 text-sm text-po-dim">
                        {entry.images.length === 1
                          ? t('webDashboard.session.imagesAttachedOne', '{count} image attached', {
                              count: entry.images.length,
                            })
                          : t('webDashboard.session.imagesAttachedOther', '{count} images attached', {
                              count: entry.images.length,
                            })}
                      </p>
                    ) : null}
                  </div>
                  {entry.disposition === 'pending' && onPromote ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid={`queue-steer-${String(index)}`}
                      aria-label={
                        operationId === undefined
                          ? t('webDashboard.session.queueSendNowLabel', 'send now queued message {index}', {
                              index: String(index + 1),
                            })
                          : t('webDashboard.session.queueSteerLabel', 'steer queued message {index}', {
                              index: String(index + 1),
                            })
                      }
                      disabled={actionDisabled}
                      onClick={() => void act(`send:${entry.id}`, () => onPromote(entry.id, operationId))}
                      className="h-7 shrink-0 text-po-cyan"
                    >
                      {pending === `send:${entry.id}`
                        ? t('webDashboard.session.queueSending', 'sending…')
                        : operationId === undefined
                          ? t('webDashboard.session.queueSendNow', 'send now')
                          : t('webDashboard.session.queueSteer', 'steer')}
                    </Button>
                  ) : null}
                  <Button
                    variant="ghost"
                    size="icon"
                    data-testid={`queue-delete-${String(index)}`}
                    aria-label={t('webDashboard.session.queueDeleteLabel', 'delete queued message {index}', {
                      index: String(index + 1),
                    })}
                    title={
                      entry.disposition === 'handoff'
                        ? t('webDashboard.session.queueAlreadyDelivering', 'This message is already being delivered')
                        : t('webDashboard.session.queueDeleteMessage', 'Delete this message')
                    }
                    disabled={actionDisabled || entry.disposition !== 'pending'}
                    onClick={() => void act(`delete:${entry.id}`, () => onDelete(entry.id))}
                    className="h-7 w-7 shrink-0 text-po-faint hover:text-po-red"
                  >
                    <TrashIcon className="h-3.5 w-3.5" />
                  </Button>
                </li>
              ))}
              {unlisted > 0 ? (
                <li
                  data-testid="queue-sheet-unlisted"
                  className="rounded-md border border-dashed border-po-border px-3 py-2.5 text-sm text-po-dim"
                >
                  {unlisted === 1
                    ? t(
                        'webDashboard.session.queueUnlistedOne',
                        '{count} more queued message is waiting in the session. Their text is not available in this browser.',
                        { count: unlisted },
                      )
                    : t(
                        'webDashboard.session.queueUnlistedOther',
                        '{count} more queued messages are waiting in the session. Their text is not available in this browser.',
                        { count: unlisted },
                      )}
                </li>
              ) : null}
            </ol>
            {paused && onResume ? (
              <Button
                variant="subtle"
                size="sm"
                data-testid="queue-resume"
                className="mt-2 w-full"
                disabled={actionDisabled}
                onClick={() => void act('resume', onResume)}
              >
                {pending === 'resume'
                  ? t('webDashboard.session.queueResuming', 'resuming…')
                  : t('webDashboard.session.queueResume', 'resume queued messages')}
              </Button>
            ) : null}
            {count > 0 ? (
              <Button
                variant="danger"
                size="sm"
                data-testid="queue-clear"
                className="mt-2 w-full"
                disabled={actionDisabled}
                onClick={() => void act('clear', onClear)}
              >
                {pending === 'clear'
                  ? t('webDashboard.session.queueDeleting', 'deleting…')
                  : t('webDashboard.session.queueDeleteAll', 'delete all queued messages')}
              </Button>
            ) : null}
            {pending !== null ? (
              <output className="mt-2 block text-sm text-po-dim">
                {t('webDashboard.session.queueAwaitingAck', 'waiting for the session to acknowledge this action…')}
              </output>
            ) : null}
            {error !== null ? (
              <p role="alert" data-testid="queue-error" className="mt-2 text-sm text-po-red">
                {error}
              </p>
            ) : clearAcknowledged && count > 0 ? (
              <output data-testid="queue-clear-remaining" className="mt-2 block text-sm text-po-dim">
                {t(
                  'webDashboard.session.queueClearRemaining',
                  'Messages remain or await confirmation. Messages being delivered or with uncertain delivery cannot be cleared.',
                )}
              </output>
            ) : null}
          </DialogBody>
        </DialogContent>
      </Dialog>
    </>
  );
}
