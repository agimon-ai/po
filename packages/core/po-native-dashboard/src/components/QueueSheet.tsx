import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  ChevronUpIcon,
  RefreshIcon,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
  TrashIcon,
  fontOf,
} from '@agimon-ai/po-native-components';
import {
  clearQueuedMessages,
  deleteQueuedMessage,
  promoteQueuedMessage,
  type QueuedEntry,
  resumeQueuedMessages,
  sessionStoreFor,
} from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

export interface QueueSheetProps {
  /** Messages the session holds: listed entries plus any whose text this phone does not have. */
  count: number;
  entries: readonly QueuedEntry[];
  paused?: boolean;
  disabled?: boolean;
  /** The running operation a promoted message steers into; absent sends it now. */
  operationId?: string;
  onDelete: (id: string) => Promise<void>;
  onClear: () => Promise<void>;
  onPromote?: (id: string, operationId?: string) => Promise<void>;
  onResume?: () => Promise<void>;
  /** Story seam: open the sheet at first render. */
  defaultOpen?: boolean;
  /** Story seam: show a delivery error. */
  initialError?: string;
}

/**
 * The phone's queued-message strip and sheet above the Composer, mirroring the cockpit QueueSheet
 * (plan 7.2): Promote (steer or send now), Remove, Clear all and Resume, each awaiting the session's ack.
 */
export function QueueSheet({
  count,
  entries,
  paused = false,
  disabled = false,
  operationId,
  onDelete,
  onClear,
  onPromote,
  onResume,
  defaultOpen = false,
  initialError,
}: QueueSheetProps) {
  const t = useT();
  const [open, setOpen] = useState(defaultOpen);
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(initialError ?? null);
  if (count === 0 && !open) return null;
  const unlisted = Math.max(0, count - entries.length);
  const label =
    count === 1
      ? t('webDashboard.session.queuedCountOne', '{count} queued message', { count: String(count) })
      : t('webDashboard.session.queuedCountOther', '{count} queued messages', { count: String(count) });
  const busy = disabled || pending !== null;
  const act = async (action: string, command: () => Promise<void>) => {
    if (busy) return;
    setPending(action);
    setError(null);
    try {
      await command();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setPending(null);
    }
  };
  return (
    <>
      {count > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={label}
          accessibilityHint={t('webDashboard.session.viewQueue', 'view queue')}
          testID="composer-queued"
          onPress={() => setOpen(true)}
          style={styles.strip}
        >
          <View style={styles.stripLead}>
            <RefreshIcon size={12} color="cyan" />
            <Text style={styles.stripLabel}>{label}</Text>
            <Text style={styles.stripHint} numberOfLines={1}>
              {paused
                ? t('webDashboard.session.queuePausedUntilResumed', 'paused until resumed')
                : t('webDashboard.session.queueWaitingForRun', 'waiting for the current run')}
            </Text>
          </View>
          <ChevronUpIcon size={12} color="dim" />
        </Pressable>
      ) : null}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>{t('webDashboard.session.queueSheetTitle', 'queued messages')}</SheetTitle>
            <Text style={styles.subtitle}>
              {paused
                ? t('webDashboard.session.queuePaused', 'paused')
                : t('webDashboard.session.queueLabelWaiting', '{label} waiting', { label })}
            </Text>
          </SheetHeader>
          <SheetBody>
            <View style={styles.list} testID="queue-sheet">
              {entries.map((entry, index) => (
                <View key={entry.id} style={styles.row} testID="queue-sheet-item">
                  <Text style={styles.index}>{String(index + 1).padStart(2, '0')}</Text>
                  <View style={styles.rowBody}>
                    <Text style={styles.rowText}>{entry.text}</Text>
                    {entry.images?.length ? (
                      <Text style={styles.rowMeta}>
                        {entry.images.length === 1
                          ? t('webDashboard.session.imagesAttachedOne', '{count} image attached', { count: 1 })
                          : t('webDashboard.session.imagesAttachedOther', '{count} images attached', {
                              count: entry.images.length,
                            })}
                      </Text>
                    ) : null}
                  </View>
                  {entry.disposition === 'pending' && onPromote ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      accessibilityLabel={
                        operationId === undefined
                          ? t('webDashboard.session.queueSendNowLabel', 'send now queued message {index}', {
                              index: String(index + 1),
                            })
                          : t('webDashboard.session.queueSteerLabel', 'steer queued message {index}', {
                              index: String(index + 1),
                            })
                      }
                      onPress={() => void act(`send:${entry.id}`, () => onPromote(entry.id, operationId))}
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
                    disabled={busy || entry.disposition !== 'pending'}
                    accessibilityLabel={t('webDashboard.session.queueDeleteLabel', 'delete queued message {index}', {
                      index: String(index + 1),
                    })}
                    onPress={() => void act(`delete:${entry.id}`, () => onDelete(entry.id))}
                  >
                    <TrashIcon size={14} color="faint" />
                  </Button>
                </View>
              ))}
              {unlisted > 0 ? (
                <Text style={styles.unlisted}>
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
                </Text>
              ) : null}
            </View>
            {paused && onResume ? (
              <Button variant="primary" size="md" disabled={busy} onPress={() => void act('resume', onResume)}>
                {pending === 'resume'
                  ? t('webDashboard.session.queueResuming', 'resuming…')
                  : t('webDashboard.session.queueResume', 'resume queued messages')}
              </Button>
            ) : null}
            {count > 0 ? (
              <Button variant="danger" size="md" disabled={busy} onPress={() => void act('clear', onClear)}>
                {pending === 'clear'
                  ? t('webDashboard.session.queueDeleting', 'deleting…')
                  : t('webDashboard.session.queueDeleteAll', 'delete all queued messages')}
              </Button>
            ) : null}
            {pending !== null ? (
              <Text style={styles.rowMeta} accessibilityLiveRegion="polite">
                {t('webDashboard.session.queueAwaitingAck', 'waiting for the session to acknowledge this action…')}
              </Text>
            ) : null}
            {error !== null ? (
              <Text style={styles.error} accessibilityRole="alert" testID="queue-error">
                {error}
              </Text>
            ) : null}
          </SheetBody>
        </SheetContent>
      </Sheet>
    </>
  );
}

/** The session's live queue above the Composer: its own store's queued entries and lifecycle, its own actions. */
export function SessionQueueSheet({ sessionId, disabled = false }: { sessionId: string; disabled?: boolean }) {
  const store = sessionStoreFor(sessionId);
  const entries = useStore(store, (state) => state.entries);
  const lifecycle = useStore(store, (state) => state.lifecycle);
  const queued = entries.filter((entry): entry is QueuedEntry => entry.kind === 'queued');
  const count = Math.max(queued.length, lifecycle?.queue?.length ?? 0);
  return (
    <QueueSheet
      key={sessionId}
      count={count}
      entries={queued}
      disabled={disabled || lifecycle === null}
      paused={lifecycle?.paused === true}
      {...(lifecycle?.operation?.id === undefined ? {} : { operationId: lifecycle.operation.id })}
      onClear={() => clearQueuedMessages(sessionId)}
      onDelete={(id) => deleteQueuedMessage(id, count, sessionId)}
      onPromote={(id, operationId) => promoteQueuedMessage(id, operationId, sessionId)}
      onResume={() => resumeQueuedMessages(sessionId)}
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  strip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 44,
    marginHorizontal: theme.spacing(4),
    marginBottom: theme.spacing(2),
    paddingHorizontal: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.panel,
  },
  stripLead: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), flexShrink: 1 },
  stripLabel: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  stripHint: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    color: theme.colors.dim,
    flexShrink: 1,
  },
  subtitle: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  list: { gap: theme.spacing(1.5), marginBottom: theme.spacing(2) },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: theme.spacing(3),
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(2.5),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.deep,
  },
  index: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.xs,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.cyan,
    paddingTop: 2,
  },
  rowBody: { flex: 1, minWidth: 0 },
  rowText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  rowMeta: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    color: theme.colors.dim,
    marginTop: theme.spacing(1),
  },
  unlisted: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    color: theme.colors.dim,
    padding: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: theme.colors.border,
  },
  error: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    color: theme.colors.red,
    marginTop: theme.spacing(2),
  },
}));
