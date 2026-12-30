import { Button, fontOf, InfoStrip, PoNativeProvider, SendIcon, Textarea } from '@agimon-ai/po-native-components';
import type { OutboxItem } from '@agimon-ai/po-web-dashboard/core';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { OfflineOutboxStrip } from './OfflineOutboxStrip';
import { OriginalMessage, ReplacementChoices } from './ReplacementChoices';

export const meta = {
  title: 'Native/Design/Composer offline queue',
  tags: ['style-system', 'native'],
};
export default meta;

const room = {
  schemaVersion: 2 as const,
  hostId: 'host-1',
  workspaceId: 'workspace-1',
  accountKey: { userId: 'person', orgId: null },
  destination: 'assistant' as const,
  audienceRevision: 1,
  participationRevision: 1,
  targetProfileId: null,
  targetProfileVersion: null,
  attachments: [],
  quotes: [],
};

const sampleQueue: OutboxItem[] = [
  {
    ...room,
    clientRequestId: '018bcfe5-6800-7000-8000-000000000000',
    deliveryState: 'pending',
    payloadDigest: 'd4b55cae0f457fe827b21b712da2fb4cf004e378a74625df9d88679cd62538fd',
    authority: 'host-1',
    sessionId: 'session-1',
    intent: 'next_run',
    message: 'Summarize the verification results and list any remaining blockers.',
    createdAt: 1_700_000_000_000,
    expiresAt: 1_700_086_400_000,
    status: 'queued',
    dispatchedOnce: false,
  },
  {
    ...room,
    clientRequestId: '018bcfe5-6800-7000-8000-000000000001',
    deliveryState: 'reconciling',
    payloadDigest: '5898a7c1193f460469dfa38c975672021c7514f1447883b99ad9abc72302cc82',
    authority: 'host-1',
    sessionId: 'session-1',
    intent: 'next_run',
    message: 'Run the Cloudflare soak telemetry summary once reconnected.',
    createdAt: 1_700_000_060_000,
    expiresAt: 1_700_086_460_000,
    status: 'draining',
    dispatchedOnce: true,
  },
  {
    ...room,
    clientRequestId: '018bcfe5-6800-7000-8000-000000000002',
    deliveryState: 'paused_conflict',
    payloadDigest: '04654f7bf5490e4006639e9904fd011ec4637de11e0360eb180173ee3886537e',
    authority: 'host-1',
    sessionId: 'session-1',
    intent: 'next_run',
    message: 'Deploy the updated worker configuration after checks pass.',
    createdAt: 1_700_000_120_000,
    expiresAt: 1_700_086_520_000,
    status: 'paused',
    dispatchedOnce: false,
    pauseReason: 'expired',
  },
];

function Target({
  dark = false,
  draft = 'Follow up on the iOS soak latency numbers once we are back online.',
  items = sampleQueue,
}: {
  dark?: boolean;
  draft?: string;
  items?: readonly OutboxItem[];
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(dark ? 'dark' : 'light');
  const slashBlocked = draft.trim().startsWith('/');
  return (
    <PoNativeProvider>
      <View style={styles.screen}>
        <View style={styles.dock}>
          <OfflineOutboxStrip items={items} onCancel={() => undefined} />
          {slashBlocked ? (
            <Text style={styles.hint}>Slash commands and attachments send while online only.</Text>
          ) : null}
          <View style={styles.plain}>
            <Textarea style={styles.input} value={draft} onChangeText={() => undefined} accessibilityLabel="Message" />
            <View style={styles.row}>
              <View style={styles.flex} />
              <Button variant="outline" size="md" disabled={slashBlocked} onPress={() => undefined}>
                <Text style={styles.offlineButtonText}>Send when online</Text>
              </Button>
              <Button variant="primary" size="md" disabled onPress={() => undefined}>
                <View style={styles.send}>
                  <SendIcon size={14} color="on-selected" />
                  <Text style={styles.sendText}>Send</Text>
                </View>
              </Button>
            </View>
          </View>
        </View>
      </View>
    </PoNativeProvider>
  );
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  return {
    screen: {
      width: 402,
      minHeight: 540,
      justifyContent: 'flex-end',
      backgroundColor: theme.colors.bg,
    },
    dock: {
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(3),
      backgroundColor: theme.colors.bg,
    },
    plain: { gap: theme.spacing(2) },
    input: {
      minHeight: 48,
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(3),
      borderRadius: 22,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: 'transparent',
      color: theme.colors.text,
      fontSize: theme.fontSize.lg,
      lineHeight: theme.lineHeight.lg,
    },
    row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    flex: { flex: 1 },
    hint: {
      fontFamily: sans,
      fontSize: theme.fontSize.xs,
      lineHeight: theme.lineHeight.xs,
      color: theme.colors.dim,
      paddingHorizontal: theme.spacing(1),
    },
    offlineButtonText: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.text,
    },
    send: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5) },
    sendText: {
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeight.base,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors['on-selected'],
    },
  };
});

export const Playground = { render: () => <Target /> };
export const Dark = { render: () => <Target dark /> };
export const SlashBlocked = { render: () => <Target draft="/compact" items={[sampleQueue[0]!]} /> };
function ProtectedComposer({ scheme, state }: { scheme: 'light' | 'dark'; state: 'viewer' | 'revoked' | 'conflict' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  const [choice, setChoice] = useState<'keep' | 'restore'>();
  return (
    <PoNativeProvider>
      <View style={styles.screen}>
        <View style={styles.dock}>
          {state === 'revoked' ? (
            <InfoStrip message="Access removed. Drafts and queued messages are hidden." />
          ) : state === 'viewer' ? (
            <>
              <Text style={styles.hint}>Po: All 12 checks passed.</Text>
              <InfoStrip message="Read only. You can view messages, but you can’t send or queue them." />
            </>
          ) : (
            <>
              {choice === 'restore' ? (
                <>
                  <Text style={styles.hint}>Restored to queue</Text>
                  <Text style={styles.hint}>{sampleQueue[0]!.message}</Text>
                </>
              ) : (
                <OriginalMessage message={sampleQueue[0]!.message} />
              )}
              <Textarea value="List the remaining blockers by severity." accessibilityLabel="Current draft" readOnly />
              {choice ? (
                <InfoStrip
                  message={
                    choice === 'restore'
                      ? 'Original queued. Your edits are still in the draft.'
                      : 'Draft kept. Nothing was queued.'
                  }
                />
              ) : (
                <ReplacementChoices
                  resolve={(action) => setChoice(action === 'restore-original' ? 'restore' : 'keep')}
                />
              )}
            </>
          )}
        </View>
      </View>
    </PoNativeProvider>
  );
}
export const ReadOnlyViewer = { tags: ['mockup'], render: () => <ProtectedComposer state="viewer" scheme="light" /> };
export const ReadOnlyViewerDark = {
  tags: ['mockup'],
  render: () => <ProtectedComposer state="viewer" scheme="dark" />,
};
export const RevokedRedacted = { tags: ['mockup'], render: () => <ProtectedComposer state="revoked" scheme="light" /> };
export const RevokedRedactedDark = {
  tags: ['mockup'],
  render: () => <ProtectedComposer state="revoked" scheme="dark" />,
};
export const AtomicUndoConflict = {
  tags: ['mockup'],
  render: () => <ProtectedComposer state="conflict" scheme="light" />,
};
export const AtomicUndoConflictDark = {
  tags: ['mockup'],
  render: () => <ProtectedComposer state="conflict" scheme="dark" />,
};
