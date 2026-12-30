import { useT } from '@agimon-ai/po-core/native';
import { Button, fontOf, SendIcon } from '@agimon-ai/po-native-components';
import { useSyncExternalStore } from 'react';
import { Text, TextInput, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import { childDraftStore, type ChildDraftScope, type ChildSteer } from './childDraftStore';

export function ChildGuidanceComposer({
  scope,
  steer,
  quiet,
  canSend,
}: {
  scope: ChildDraftScope;
  steer: ChildSteer;
  quiet?: boolean;
  canSend: () => boolean;
}) {
  const t = useT();
  const { theme } = useUnistyles();
  const draft = useSyncExternalStore(childDraftStore.subscribe, () => childDraftStore.read(scope));
  const outcome = draft.outcome;
  const message =
    outcome &&
    ('notice' in outcome
      ? outcome.notice
      : 'error' in outcome
        ? outcome.error
        : 'reason' in outcome
          ? outcome.reason
          : undefined);
  const send = t('nativeDashboard.composer.send', 'Send');
  const locked = Boolean(draft.pending || draft.submitted || outcome?.status === 'conflict' || steer.disabledReason);
  return (
    <View style={styles.dock}>
      {message ? (
        <Text accessibilityLiveRegion="polite" style={styles.note}>
          {message}
        </Text>
      ) : null}
      {draft.submitted ? (
        <>
          <Text numberOfLines={3} style={styles.note}>
            {draft.submitted}
          </Text>
          <View style={styles.actions}>
            <Button
              variant="outline"
              onPress={() => {
                if (canSend()) childDraftStore.dismiss(scope, true);
              }}
            >
              {t('nativeDashboard.child.copyDraft', 'Copy to draft')}
            </Button>
            <Button variant="subtle" onPress={() => childDraftStore.dismiss(scope)}>
              {t('nativeDashboard.child.dismiss', 'Dismiss')}
            </Button>
          </View>
        </>
      ) : outcome?.status === 'conflict' ? (
        <>
          <Text selectable style={styles.note}>
            {draft.text}
          </Text>
          {steer.onRefreshConflict ? (
            <Button
              variant="outline"
              onPress={() => {
                if (canSend()) void steer.onRefreshConflict?.();
              }}
            >
              {t('nativeDashboard.child.refresh', 'Refresh run')}
            </Button>
          ) : null}
        </>
      ) : (
        <>
          {steer.disabledReason || steer.hint ? (
            <Text style={styles.note}>{steer.disabledReason ?? steer.hint}</Text>
          ) : null}
          <View style={styles.row}>
            <TextInput
              multiline
              submitBehavior="newline"
              accessibilityLabel={steer.placeholder}
              placeholder={steer.placeholder}
              placeholderTextColor={theme.colors.dim}
              style={styles.input}
              editable={!locked}
              value={draft.text}
              onChangeText={(text) => {
                if (canSend()) childDraftStore.edit(scope, text);
              }}
            />
            <Button
              variant="primary"
              style={styles.send}
              size={quiet ? 'icon-md' : 'md'}
              accessibilityLabel={send}
              disabled={locked || !draft.text.trim()}
              onPress={() => {
                if (!locked && canSend())
                  void childDraftStore.send(
                    scope,
                    steer.send,
                    t(
                      'nativeDashboard.child.uncertain',
                      'Delivery could not be confirmed. Check the conversation before sending again.',
                    ),
                  );
              }}
            >
              {quiet ? <SendIcon color="on-selected" size={16} /> : send}
            </Button>
          </View>
        </>
      )}
    </View>
  );
}
const styles = StyleSheet.create((theme, rt) => ({
  dock: {
    gap: theme.spacing(2),
    padding: theme.spacing(3),
    paddingBottom: theme.spacing(2) + (rt.insets.ime > 0 ? 0 : rt.insets.bottom),
    backgroundColor: theme.colors.bg,
  },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    borderRadius: 22,
    borderWidth: 1,
    borderColor: theme.colors.border,
    padding: theme.spacing(1),
  },
  send: { minWidth: 44, minHeight: 44, borderRadius: 22 },
  input: {
    flex: 1,
    paddingVertical: theme.spacing(2.5),
    minHeight: 44,
    maxHeight: 140,
    paddingHorizontal: theme.spacing(3),
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
  },
  note: { color: theme.colors.dim, fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base },
}));
