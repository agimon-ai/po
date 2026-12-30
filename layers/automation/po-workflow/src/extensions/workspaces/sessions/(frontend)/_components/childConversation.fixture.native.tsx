import { useT, type ChildConversationSpec } from '@agimon-ai/po-core/native';
import { Button, Input, fontOf, StatusBadge } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

/** The plugin contract only. Template packages own fidelity for the full transcript. */
export function StoryChild({ spec }: { spec: ChildConversationSpec }) {
  const t = useT();
  const [message, edit] = useState(t('workflow.ui.fixtureTokenCheck', 'Check token expiry first'));
  const [notice, show] = useState('');
  return (
    <View style={styles.frame}>
      <View style={styles.row}>
        <Text accessibilityRole="header" style={styles.title}>
          {spec.identity.name} {spec.identity.shortId}
        </Text>
        {spec.status && (
          <StatusBadge tone={spec.status.tone === 'warn' ? 'info' : spec.status.tone}>{spec.status.label}</StatusBadge>
        )}
      </View>
      <Text style={styles.body}>
        {t('workflow.ui.fixtureStaleToken', 'Checked the failing request. The stale token is in the session cache.')}
      </Text>
      {spec.steer ? (
        <>
          <Input placeholder={spec.steer.placeholder} value={message} onChangeText={edit} />
          <Button
            size="sm"
            variant="primary"
            disabled={!message.trim()}
            onPress={() => {
              show(t('workflow.ui.steerSent', 'Guidance sent to step.'));
              edit('');
            }}
          >
            {t('workflow.ui.sendGuidance', 'Send guidance')}
          </Button>
        </>
      ) : (
        <Text style={styles.body}>{spec.readOnly?.reason}</Text>
      )}
      {spec.readOnly?.action && (
        <Button
          size="sm"
          variant="outline"
          onPress={() => show(t('workflow.ui.mainConversation', 'Main conversation'))}
        >
          {spec.readOnly.action.label}
        </Button>
      )}
      {notice ? (
        <Text accessibilityLiveRegion="polite" style={styles.body}>
          {notice}
        </Text>
      ) : null}
      {spec.footer}
    </View>
  );
}
const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  frame: { backgroundColor: theme.colors.bg, padding: theme.spacing(4), gap: theme.spacing(3) },
  row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), flexWrap: 'wrap' },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    color: theme.colors.hi,
    fontWeight: theme.fontWeight.semibold,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    color: theme.colors.text,
    lineHeight: theme.lineHeight.base,
  },
}));
