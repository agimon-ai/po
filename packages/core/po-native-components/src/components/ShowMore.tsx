import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';
import { Button } from './Button';

export interface ShowMoreProps {
  label: string;
  summary?: string;
  onPress: () => void;
}

/** A bounded preview's explicit next part. The caller keeps the complete source. */
export function ShowMore({ label, summary, onPress }: ShowMoreProps) {
  return (
    <View style={styles.reveal}>
      {summary ? <Text style={styles.summary}>{summary}</Text> : null}
      <Button variant="ghost" onPress={onPress} style={styles.button}>
        {label}
      </Button>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  reveal: { gap: theme.spacing(1) },
  summary: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
  },
  button: { alignSelf: 'flex-start', minHeight: 44 },
}));
