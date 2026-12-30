import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  fontOf,
  ListRow,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-native-components';
import type { InstalledUserMessageAction } from '@agimon-ai/po-web-dashboard/core';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

/** The message long-pressed: its id, its prose with agent-only notes removed, and who wrote it. */
export interface MessageActionsTarget {
  id: string;
  text: string;
  role: 'user' | 'assistant';
  /** The recorded sender or persona; absent for the person's own message or the default assistant. */
  authorName?: string;
}

export interface MessageActionsSheetProps {
  sessionId: string;
  /** The message long-pressed; undefined keeps the sheet closed. */
  message?: MessageActionsTarget;
  /** Plugin actions, offered on the person's messages only. */
  actions: readonly InstalledUserMessageAction[];
  onClose: () => void;
  /** Quotes the message into the composer. */
  onQuote?: (text: string) => void;
  /** Copies the message text. */
  onCopy?: (text: string) => void;
  /** Rewind for this session: whether it can run now, why not, and the call that waits for the host. */
  rewind?: { available: boolean; reason?: string; run: (messageId: string) => Promise<boolean> };
}

/** The sheet's title: whose message this is. */
export function messageActionsTitle(message: MessageActionsTarget | undefined, t: ReturnType<typeof useT>): string {
  if (message?.role === 'assistant')
    return t('nativeDashboard.messageActions.replyFrom', 'Reply from {name}', { name: message.authorName ?? 'Po' });
  if (message?.role === 'user' && message.authorName)
    return t('nativeDashboard.messageActions.messageFrom', 'Message from {name}', { name: message.authorName });
  if (message?.role === 'user') return t('nativeDashboard.messageActions.title', 'Your message');
  return t('nativeDashboard.messageActions.actions', 'Message actions');
}

/** The phone's message menu, as the cockpit's: Quote, Copy, Rewind to here, then plugin actions on your messages. */
export function MessageActionsSheet({
  sessionId,
  message,
  actions,
  onClose,
  onQuote,
  onCopy,
  rewind,
}: MessageActionsSheetProps) {
  const t = useT();
  const [confirming, setConfirming] = useState<string>();
  const [busy, setBusy] = useState(false);
  const close = () => {
    setConfirming(undefined);
    onClose();
  };
  const plugins = message?.role === 'user' ? actions : [];
  return (
    <Sheet open={message !== undefined} onOpenChange={(open) => !open && close()}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>{messageActionsTitle(message, t)}</SheetTitle>
        </SheetHeader>
        {message ? (
          <SheetBody>
            {message.text ? (
              <Text style={styles.preview} numberOfLines={2}>
                {message.text}
              </Text>
            ) : null}
            {confirming === message.id && rewind ? (
              <View style={styles.confirm} accessibilityRole="alert">
                <Text style={styles.confirmText}>
                  {t(
                    'nativeDashboard.messageActions.rewindConfirm',
                    'Rewind to here? Later messages leave this conversation; your message returns to the composer.',
                  )}
                </Text>
                <View style={styles.confirmRow}>
                  <Button variant="outline" onPress={() => setConfirming(undefined)} disabled={busy}>
                    {t('nativeDashboard.messageActions.cancel', 'Cancel')}
                  </Button>
                  <Button
                    variant="danger"
                    disabled={busy}
                    onPress={() => {
                      setBusy(true);
                      // rewindToMessageWithAck never rejects and posts its own notice when the host refuses.
                      void rewind.run(message.id).then((done) => {
                        setBusy(false);
                        if (done) close();
                        else setConfirming(undefined);
                      });
                    }}
                  >
                    {busy
                      ? t('nativeDashboard.messageActions.rewinding', 'Rewinding\u2026')
                      : t('nativeDashboard.messageActions.rewind', 'Rewind')}
                  </Button>
                </View>
              </View>
            ) : (
              <>
                {onQuote && message.text ? (
                  <ListRow
                    title={t('nativeDashboard.messageActions.quote', 'Quote')}
                    onPress={() => {
                      close();
                      onQuote(message.text);
                    }}
                  />
                ) : null}
                {onCopy && message.text ? (
                  <ListRow
                    title={t('nativeDashboard.messageActions.copy', 'Copy')}
                    onPress={() => {
                      close();
                      onCopy(message.text);
                    }}
                  />
                ) : null}
                {rewind ? (
                  <ListRow
                    title={t('nativeDashboard.messageActions.rewindToHere', 'Rewind to here')}
                    description={rewind.available ? undefined : rewind.reason}
                    disabled={!rewind.available}
                    onPress={() => setConfirming(message.id)}
                  />
                ) : null}
                {plugins.map((action) => (
                  <ListRow
                    key={`${action.pluginId}:${action.id}`}
                    title={action.translateLabel?.(t) ?? action.label}
                    onPress={() => {
                      close();
                      action.run({ sessionId, messageId: message.id, text: message.text });
                    }}
                  />
                ))}
              </>
            )}
          </SheetBody>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  return {
    preview: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      color: theme.colors.dim,
      paddingHorizontal: theme.spacing(4),
      paddingBottom: theme.spacing(2),
    },
    confirm: { gap: theme.spacing(3), paddingHorizontal: theme.spacing(4), paddingVertical: theme.spacing(2) },
    confirmText: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      color: theme.colors.text,
    },
    confirmRow: { flexDirection: 'row', justifyContent: 'flex-end', gap: theme.spacing(2) },
  };
});
