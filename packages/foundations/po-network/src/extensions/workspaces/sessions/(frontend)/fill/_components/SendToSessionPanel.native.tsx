import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSessionOption, WebPluginSlotProps } from '@agimon-ai/po-core/native';
import {
  Button,
  Dot,
  EmptyState,
  fontOf,
  Input,
  ListRow,
  MessageIcon,
  SearchIcon,
  SheetBody,
  SheetDescription,
  SheetFooter,
} from '@agimon-ai/po-native-components';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { sendToSession } from '../../_lib/sendToSessionRequest.native';

/**
 * The phone's "Send to session…" page of the composer's Insert sheet: pick a
 * live session, then Send steers what the person typed into it.
 *
 * DESIGN PATTERNS:
 * - The draft is taken only at Send, so opening and leaving the page never
 *   touches it. A refused send keeps the taken text for a retry and hands it
 *   back to the composer when the page goes away.
 * - The sheet closes when the page appends to the draft; an empty append
 *   closes it and leaves the draft alone.
 *
 * AVOID:
 * - Sending on a row tap. On a phone a mis-tap would send; Send is its own button.
 */

const TONE = { running: 'green', waiting: 'magenta', idle: 'neutral' } as const;

/** The Insert sheet page: lists the computer's live sessions and steers the composer's text into one. */
export function SendToSessionPanel({
  sessionId,
  listSessions,
  takeComposerDraft,
  appendComposerDraft,
}: WebPluginSlotProps) {
  const t = useT();
  const [sessions] = useState(() => listSessions?.() ?? []);
  const [to, setTo] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Text taken from the composer and not yet delivered; `live` is false once the page is gone.
  const held = useRef<{ text?: string; inFlight: boolean; live: boolean }>({ inFlight: false, live: true });
  const giveBack = useRef(appendComposerDraft);
  useEffect(() => {
    giveBack.current = appendComposerDraft;
  }, [appendComposerDraft]);
  useEffect(() => {
    const state = held.current;
    state.live = true;
    return () => {
      state.live = false;
      if (state.text !== undefined && !state.inFlight) giveBack.current(state.text);
    };
  }, []);

  const send = async (): Promise<void> => {
    if (to === undefined || sessionId === null) return;
    const state = held.current;
    const text = state.text ?? takeComposerDraft?.() ?? '';
    if (text.trim() === '') {
      setError(t('session.ui.writeSomethingToSend', 'Write something to send.'));
      return;
    }
    state.text = text;
    state.inFlight = true;
    setBusy(true);
    setError('');
    const refusal = await sendToSession({ from: sessionId, to, text: text.trim() });
    state.inFlight = false;
    if (refusal === undefined) state.text = undefined;
    if (!state.live) {
      if (state.text !== undefined) giveBack.current(state.text);
      return;
    }
    if (refusal === undefined) {
      giveBack.current('');
      return;
    }
    setBusy(false);
    setError(refusal);
  };

  return (
    <SendToSessionView
      sessions={sessions}
      to={to}
      busy={busy}
      error={error}
      onPick={setTo}
      onSend={() => void send()}
    />
  );
}

export interface SendToSessionViewProps {
  sessions: readonly WebPluginSessionOption[];
  to: string | undefined;
  busy: boolean;
  /** The server's refusal, shown above the list; empty when there is none. */
  error: string;
  onPick: (id: string) => void;
  onSend: () => void;
}

export function SendToSessionView({ sessions, to, busy, error, onPick, onSend }: SendToSessionViewProps) {
  const t = useT();
  const [filter, setFilter] = useState('');
  const shown = useMemo(() => {
    const query = filter.trim().toLowerCase();
    return query === ''
      ? sessions
      : sessions.filter((session) => `${session.name} ${session.detail}`.toLowerCase().includes(query));
  }, [filter, sessions]);
  const target = sessions.find((session) => session.id === to);

  return (
    <>
      <SheetBody>
        <SheetDescription>
          {t('session.ui.sendDraftDescription', 'Send what you typed to another session. It arrives there from you.')}
        </SheetDescription>
        {error === '' ? null : (
          <Text accessibilityRole="alert" style={styles.alert}>
            {error}
          </Text>
        )}
        {sessions.length === 0 ? (
          <EmptyState
            size="compact"
            icon={<MessageIcon size={16} />}
            title={t('session.ui.noOtherSessionRunning', 'No other session is running')}
            description={t('session.ui.openThenSend', 'Open one, then send.')}
          />
        ) : (
          <>
            <Input
              accessibilityLabel={t('session.ui.filterSessions', 'Filter sessions')}
              placeholder={t('session.ui.filterSessions', 'Filter sessions')}
              value={filter}
              onChangeText={setFilter}
            />
            {shown.length === 0 ? (
              <EmptyState
                size="compact"
                icon={<SearchIcon size={16} />}
                title={t('session.ui.noFilterMatches', 'Nothing matches that filter')}
                secondaryAction={{ label: t('session.ui.clearFilter', 'Clear filter'), onAction: () => setFilter('') }}
              />
            ) : (
              <View style={styles.rows}>
                {shown.map((session, index) => (
                  <View key={session.id}>
                    {index > 0 ? <View style={styles.separator} /> : null}
                    <ListRow
                      accessibilityLabel={`${session.name}, ${session.detail}`}
                      selected={session.id === to}
                      disabled={busy}
                      onPress={() => onPick(session.id)}
                      disclosure={false}
                      style={styles.row}
                      leading={<Dot tone={TONE[session.state]} size="md" />}
                      title={session.name}
                      description={
                        <Text numberOfLines={1} style={styles.detail}>
                          {session.detail}
                        </Text>
                      }
                    />
                  </View>
                ))}
              </View>
            )}
          </>
        )}
      </SheetBody>
      <SheetFooter>
        <Button variant="primary" disabled={busy || target === undefined} onPress={onSend}>
          {busy
            ? t('session.ui.sending', 'Sending…')
            : target === undefined
              ? t('session.ui.pickSession', 'Pick a session')
              : t('session.ui.sendToName', 'Send to {name}', { name: target.name })}
        </Button>
      </SheetFooter>
    </>
  );
}

const styles = StyleSheet.create((theme) => {
  const small = {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  };
  return {
    rows: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors['border-soft'],
    },
    row: { paddingHorizontal: theme.spacing(1) },
    separator: { height: StyleSheet.hairlineWidth, backgroundColor: theme.colors['border-soft'] },
    detail: { ...small, color: theme.colors.dim },
    alert: { ...small, color: theme.colors.red },
  };
});
