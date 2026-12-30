import { defineFill, type WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

/** Wraps the phone's composer the same way the web fill does: `children` is the original. */
function ComposerFrame({ children }: WebPluginSlotProps) {
  return (
    <View testID="customisation-composer-frame" style={styles.frame}>
      {children}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  frame: { borderTopWidth: 1, borderColor: theme.colors.cyan },
}));

export default defineFill({ component: ComposerFrame });
