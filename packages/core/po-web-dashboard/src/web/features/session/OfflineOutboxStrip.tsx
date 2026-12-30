import { useT } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import {
  outboxComposer,
  replaceComposerFromOutbox,
  resolveComposerReplacementConflict,
  undoComposerReplacement,
} from '../../stores/composerStore';
import {
  canMoveToDraft,
  isCurrentReplacement,
  type OutboxItem,
  type OutboxItemStatus,
  type OutboxPauseReason,
  type ReplacementRecord,
} from '../../stores/offlineOutboxStore';

function statusText(
  t: ReturnType<typeof useT>,
  status: OutboxItemStatus,
  pauseReason?: OutboxPauseReason,
): { label: string; tone: string } {
  switch (status) {
    case 'draining':
      return {
        label: t('webDashboard.session.outboxSending', 'Sending…'),
        tone: 'text-po-blue',
      };
    case 'uncertain':
      return {
        label: t('webDashboard.session.outboxChecking', 'Checking delivery…'),
        tone: 'text-po-yellow',
      };
    case 'paused':
      switch (pauseReason) {
        case 'expired':
          return {
            label: t('webDashboard.session.outboxPausedExpired', 'Paused · expired before reconnect'),
            tone: 'text-po-red',
          };
        case 'conflict':
          return {
            label: t('webDashboard.session.outboxPausedConflict', 'Paused · delivery conflict'),
            tone: 'text-po-red',
          };
        case 'revoked':
          return {
            label: t('webDashboard.session.outboxPausedRevoked', 'Paused · session access changed'),
            tone: 'text-po-red',
          };
        case 'unsupported':
          return {
            label: t('webDashboard.session.outboxPausedUnsupported', 'Paused · host requires online send'),
            tone: 'text-po-red',
          };
        default:
          return {
            label: t('webDashboard.session.outboxPaused', 'Paused · review before retrying'),
            tone: 'text-po-red',
          };
      }
    default:
      return {
        label: t('webDashboard.session.outboxQueued', 'Queued · sends when online'),
        tone: 'text-po-dim',
      };
  }
}

export interface OfflineOutboxStripProps {
  items: readonly OutboxItem[];
  sessionId?: string | null;
  disabled?: boolean;
  onCancel?: (clientRequestId: string) => void;
}

type Choice = 'undo' | 'keep-draft' | 'restore-original';

export function ReplacementNotice({
  edited,
  busy,
  choose,
}: {
  edited: boolean;
  busy: boolean;
  choose: (choice: Choice) => void;
}) {
  const t = useT();
  return (
    <section
      aria-live="polite"
      className="space-y-2 rounded-xl border border-po-border-soft bg-po-deep p-3 text-sm text-po-text"
    >
      {edited ? (
        <>
          <p className="font-medium">{t('webDashboard.session.editedDraft', 'You edited the draft')}</p>
          <p className="text-po-dim">
            {t(
              'webDashboard.session.restoreQuestion',
              'Your edits stay either way. Restore the original message to send it when you reconnect?',
            )}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy} onClick={() => choose('keep-draft')}>
              {t('webDashboard.session.keepDraftOnly', 'Keep draft only')}
            </Button>
            <Button variant="ghost" disabled={busy} onClick={() => choose('restore-original')}>
              {t('webDashboard.session.restoreOriginal', 'Restore original to queue')}
            </Button>
          </div>
        </>
      ) : (
        <>
          <p>{t('webDashboard.session.movedToDraft', 'Moved the queued message to your draft.')}</p>
          <Button disabled={busy} onClick={() => choose('undo')}>
            {t('webDashboard.session.undoMove', 'Undo')}
          </Button>
        </>
      )}
    </section>
  );
}

export function OfflineOutboxStrip({ items, sessionId, disabled, onCancel }: OfflineOutboxStripProps) {
  const t = useT();
  const [record, setRecord] = useState<ReplacementRecord | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const owner = sessionId && !disabled ? outboxComposer(sessionId) : null;
  const current = record && isCurrentReplacement(record) ? record : null;
  const snapshot = current && owner?.read(current.originalEnvelope);

  async function change(action: () => Promise<boolean>) {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      setFailed(!(await action()));
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  function move(item: OutboxItem) {
    if (!sessionId || !owner || current) return;
    void change(async () => {
      const next = await replaceComposerFromOutbox(sessionId, item.clientRequestId);
      setRecord(next);
      return next !== null;
    });
  }

  function choose(choice: Choice) {
    if (!sessionId || !current || !snapshot) return;
    void change(async () => {
      const resolved = await (choice === 'undo'
        ? undoComposerReplacement(sessionId, current)
        : resolveComposerReplacementConflict(sessionId, current, choice));
      if (resolved) setRecord(null);
      return resolved;
    });
  }

  return (
    <>
      <QueueRows
        items={items}
        {...(onCancel && !busy ? { onCancel } : {})}
        canMove={(item) => !busy && !current && !!owner && canMoveToDraft(item) && !!owner.read(item)}
        move={move}
      />
      {current && snapshot && (
        <div className="mb-2">
          <ReplacementNotice edited={snapshot.revision !== current.composerRevAtReplace} busy={busy} choose={choose} />
        </div>
      )}
      {failed && (
        <p role="alert" className="mb-2 text-sm text-po-red">
          {t('webDashboard.session.moveFailed', 'Could not update the queue. Review your draft and queued messages.')}
        </p>
      )}
    </>
  );
}

function QueueRows({
  items,
  onCancel,
  canMove,
  move,
}: OfflineOutboxStripProps & {
  canMove: (item: OutboxItem) => boolean;
  move: (item: OutboxItem) => void;
}) {
  const t = useT();
  if (items.length === 0) return null;

  const heading =
    items.length === 1
      ? t('webDashboard.session.outboxHeadingOne', '1 message waiting to send when online')
      : t('webDashboard.session.outboxHeadingOther', '{count} messages waiting to send when online', {
          count: String(items.length),
        });

  return (
    <section
      aria-label={heading}
      data-testid="composer-offline-outbox"
      className="mb-2 overflow-hidden rounded-xl border border-po-border-soft bg-po-deep"
    >
      <div className="flex items-center justify-between gap-2 border-b border-po-border-soft/70 px-3.5 py-2">
        <span className="text-xs font-medium text-po-dim">{heading}</span>
        <span className="text-xs text-po-faint">{t('webDashboard.session.outboxScope', 'Offline queue')}</span>
      </div>
      <ul className="divide-y divide-po-border-soft/60">
        {items.map((item) => {
          const badge = statusText(t, item.status, item.pauseReason);
          const canCancel = onCancel !== undefined && (item.status === 'queued' || item.status === 'paused');
          return (
            <li
              key={item.clientRequestId}
              data-testid={`offline-outbox-item-${item.status}`}
              className="flex items-start justify-between gap-3 px-3.5 py-2.5"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="line-clamp-2 text-sm text-po-text">{item.message}</p>
                <p className={`text-xs ${badge.tone}`}>{badge.label}</p>
                {canMove(item) && (
                  <Button size="sm" onClick={() => move(item)}>
                    {t('webDashboard.session.moveToDraft', 'Move to draft')}
                  </Button>
                )}
              </div>
              {canCancel ? (
                <Button
                  variant="ghost"
                  size="sm"
                  data-testid="offline-outbox-cancel"
                  onClick={() => onCancel(item.clientRequestId)}
                  className="shrink-0 text-po-dim hover:text-po-text"
                >
                  {t('webDashboard.session.outboxCancel', 'Cancel')}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
