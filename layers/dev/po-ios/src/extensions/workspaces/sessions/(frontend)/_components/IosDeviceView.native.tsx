import { useT } from '@agimon-ai/po-core/native';
import { Button, fontOf } from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type {} from '../../../../../types/unistyles.native';

export function IosDeviceView({
  name,
  status,
  note,
  frame,
  controls,
  onOpenConversation,
  onClose,
}: {
  name: string;
  status: string;
  note?: string;
  frame: ReactNode;
  controls?: ReactNode;
  onOpenConversation?: () => void;
  onClose?: () => void;
}) {
  const t = useT();
  return (
    <View style={styles.screen}>
      <View style={styles.header}>
        <View style={styles.headerText}>
          <Text accessibilityRole="header" style={styles.title}>
            {name}
          </Text>
          <Text style={styles.dim}>
            {t('ios.ui.viewOnlyText', 'View only ·')} {status}
          </Text>
        </View>
        {(onOpenConversation || onClose) && (
          <View style={styles.headerActions}>
            {onOpenConversation && (
              <Button size="sm" variant="primary" onPress={onOpenConversation}>
                {t('ios.ui.askPo', 'Ask Po')}
              </Button>
            )}
            {onClose && (
              <Button size="sm" variant="outline" onPress={onClose}>
                {t('ios.ui.closeView', 'Close view')}
              </Button>
            )}
          </View>
        )}
      </View>
      <ScrollView style={styles.viewport} contentContainerStyle={styles.content}>
        {note && (
          <Text accessibilityLiveRegion="polite" style={styles.dim}>
            {note}
          </Text>
        )}
        {frame}
        {controls}
      </ScrollView>
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  header: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: theme.spacing(4),
    gap: theme.spacing(2),
    backgroundColor: theme.colors.panel,
    borderBottomWidth: 1,
    borderColor: theme.colors.border,
  },
  headerText: {
    flexShrink: 1,
    gap: theme.spacing(1),
  },
  headerActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    minHeight: 44,
    padding: theme.spacing(2),
    columnGap: theme.spacing(4),
    rowGap: theme.spacing(4),
  },
  viewport: { flex: 1, backgroundColor: theme.colors.deep },
  content: { padding: theme.spacing(4), alignItems: 'center', gap: theme.spacing(3) },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: '600',
    color: theme.colors.hi,
  },
}));
