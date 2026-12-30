import { useT } from '@agimon-ai/po-core/native';
import { Button, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

/** The raw diagnostic behind a friendly problem message: closed until the person asks for it. */
export function ShowDetails({ detail }: { detail: string | undefined }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (!detail) return null;
  return (
    <View style={styles.root}>
      <Button
        variant="ghost"
        size="sm"
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((value) => !value)}
      >
        {t('styleSystem.ui.showDetails', 'Show details')}
      </Button>
      {open ? (
        <Text selectable style={styles.detail}>
          {detail}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  root: { alignItems: 'flex-start', gap: theme.spacing(1), alignSelf: 'stretch' },
  detail: {
    alignSelf: 'stretch',
    padding: theme.spacing(2),
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.panel,
    color: theme.colors.text,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
}));
