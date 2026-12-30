import { type NativeTemplateChildConversationProps, useT } from '@agimon-ai/po-core/native';
import { Button, EmptyState, fontOf, LockIcon } from '@agimon-ai/po-native-components';
import {
  formatQuotedDraft,
  restrictSlotPropsForChildTranscript,
  subscribeThread,
  unsubscribeThread,
} from '@agimon-ai/po-web-dashboard/core';
import { setStringAsync } from 'expo-clipboard';
import { useEffect, useMemo, useState } from 'react';
import { KeyboardAvoidingView, Platform, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { childDraftStore, type ChildDraftScope } from '../components/childDraftStore';
import { ChildGuidanceComposer } from '../components/ChildGuidanceComposer';
import { MessageActionsSheet } from '../components/MessageActionsSheet';
import { nativeSlotProps } from '../components/slotProps';
import type { TimelineEntry } from '../components/TimelineItem';
import { childAccess, childTranscriptIdentity } from './childAuthority';
import {
  actionsTarget,
  LiveActivity,
  messageProse,
  SessionTimeline,
  type SessionTranscript,
  useToolActivity,
} from './SessionScreen';

export interface ChildConversationScreenProps extends NativeTemplateChildConversationProps {
  transcript?: SessionTranscript;
  quiet?: boolean;
}
/** ActivityDetail owns the single header, navigation, menu and confirmation sheets. */
export function ChildConversationScreen(props: ChildConversationScreenProps) {
  const t = useT();
  const { ownerSessionId, ownerLiveStatus, childSourceLiveStatus, spec, foreground } = props;
  const { readable, revoked } = childAccess(props);
  const { contentSessionId, transcriptKey } = childTranscriptIdentity(props);
  const hostId = spec.steer?.draftTarget.hostId;
  useEffect(() => {
    if (revoked) {
      if (ownerLiveStatus.authorization === 'denied' || contentSessionId === ownerSessionId)
        childDraftStore.clearOwner(ownerSessionId);
      else childDraftStore.clearSource(contentSessionId);
    } else if (readable) {
      if (hostId) childDraftStore.retainGeneration(hostId, ownerLiveStatus.authGeneration);
      childDraftStore.retainSourceGeneration(contentSessionId, childSourceLiveStatus.authGeneration);
    }
  }, [
    revoked,
    readable,
    hostId,
    ownerSessionId,
    contentSessionId,
    ownerLiveStatus.authGeneration,
    ownerLiveStatus.authorization,
    childSourceLiveStatus.authGeneration,
  ]);
  if (!foreground) return null;
  if (!readable)
    return (
      <EmptyState
        surface="plain"
        size="page"
        style={styles.screen}
        icon={<LockIcon />}
        title={t('nativeDashboard.child.unavailable', 'This conversation is unavailable.')}
      />
    );

  return (
    <ChildBody
      key={JSON.stringify([
        ownerSessionId,
        transcriptKey,
        spec.steer?.draftTarget.key,
        ownerLiveStatus.authGeneration,
        childSourceLiveStatus.authGeneration,
      ])}
      {...props}
    />
  );
}
const empty: readonly TimelineEntry[] = [];
function ChildBody(props: ChildConversationScreenProps) {
  const {
    ownerSessionId,
    ownerLiveStatus,
    childSourceLiveStatus,
    slotProps: host,
    spec,
    transcript,
    sessionToolRenderer,
    markdown,
    quiet,
  } = props;
  const { source, steer, notice, readOnly } = spec;
  const { contentSessionId, transcriptKey } = childTranscriptIdentity(props);
  const threadId = source.kind === 'thread' ? source.threadId : undefined;
  useEffect(() => {
    if (threadId === undefined) return;
    subscribeThread(ownerSessionId, threadId);
    return () => unsubscribeThread(ownerSessionId, threadId);
  }, [ownerSessionId, threadId]);
  const restricted = useMemo(
    () =>
      restrictSlotPropsForChildTranscript(
        host ??
          nativeSlotProps(ownerSessionId, {}, () => {}, undefined, {
            ownerLiveStatus,
            resolveSessionLiveStatus: (id) => (id === contentSessionId ? childSourceLiveStatus : undefined),
          }),
        { contentSessionId, source },
      ),
    [host, ownerSessionId, ownerLiveStatus, childSourceLiveStatus, contentSessionId, source],
  );
  const statuses = props.statuses ?? restricted.statuses;
  const activityOf = useToolActivity(contentSessionId, statuses, restricted, sessionToolRenderer);
  const [target, setTarget] = useState<TimelineEntry>();
  const scope: ChildDraftScope | undefined = steer && {
    authGeneration: ownerLiveStatus.authGeneration,
    ownerSessionId,
    contentSessionId,
    sourceGeneration: childSourceLiveStatus.authGeneration,
    target: steer.draftTarget,
  };
  const canSend = () => childAccess(props).interactive && !readOnly && !steer?.disabledReason;
  const guidance = steer && scope && !readOnly && childAccess(props).interactive;
  const quote =
    scope && guidance && !steer.disabledReason
      ? (text: string) => {
          if (canSend()) childDraftStore.edit(scope, formatQuotedDraft(childDraftStore.read(scope).text, text));
        }
      : undefined;
  const info = readOnly ?? (steer && !guidance ? { reason: steer.disabledReason } : undefined);
  const t = useT();
  return (
    <KeyboardAvoidingView style={styles.screen} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
      {notice ? (
        <View style={styles.info}>
          <Text accessibilityLiveRegion="polite" style={[styles.note, notice.tone === 'error' && styles.error]}>
            {notice.text}
          </Text>
          {notice.action ? (
            <Button variant="outline" onPress={notice.action.onPress}>
              {notice.action.label}
            </Button>
          ) : null}
        </View>
      ) : null}
      <SessionTimeline
        transcriptKey={transcriptKey}
        contentSessionId={contentSessionId}
        live
        entries={empty}
        canRetrySwitch={false}
        slotProps={restricted}
        statuses={statuses}
        sessionToolRenderer={sessionToolRenderer}
        markdown={markdown}
        transcript={transcript}
        activityOf={activityOf}
        onMessageActions={setTarget}
        onQuote={quote ? (entry) => quote(messageProse(entry)) : undefined}
      />
      <LiveActivity
        transcriptKey={transcriptKey}
        showsWork={transcript?.showsWork}
        composerCue={false}
        activityOf={activityOf}
      />
      {spec.footer}
      {guidance ? (
        <ChildGuidanceComposer scope={scope} steer={steer} quiet={quiet} canSend={canSend} />
      ) : info ? (
        <View style={styles.footer}>
          <Text style={styles.note}>{info.reason ?? t('nativeDashboard.child.viewing', 'Viewing agent activity')}</Text>
          {readOnly?.action ? (
            <Button variant="outline" onPress={readOnly.action.onPress}>
              {readOnly.action.label}
            </Button>
          ) : null}
        </View>
      ) : null}
      <MessageActionsSheet
        sessionId={contentSessionId}
        message={actionsTarget(target)}
        actions={[]}
        onClose={() => setTarget(undefined)}
        onQuote={quote}
        onCopy={(text) => {
          if (childAccess(props).readable) void setStringAsync(text);
        }}
      />
    </KeyboardAvoidingView>
  );
}
const styles = StyleSheet.create((theme, rt) => ({
  screen: { flex: 1, minHeight: 0, backgroundColor: theme.colors.bg },
  note: { fontFamily: fontOf(theme.fontFamily.sans), color: theme.colors.dim, fontSize: theme.fontSize.base },
  error: { color: theme.colors.red },
  info: { gap: theme.spacing(2), padding: theme.spacing(3) },
  footer: {
    gap: theme.spacing(2),
    padding: theme.spacing(3),
    paddingBottom: theme.spacing(2) + (rt.insets.ime > 0 ? 0 : rt.insets.bottom),
  },
}));
