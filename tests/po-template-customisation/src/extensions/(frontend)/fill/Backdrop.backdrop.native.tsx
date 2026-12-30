import { defineFill } from '@agimon-ai/po-core/native';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

/** Cyan and violet glows behind every screen; the app lets them show through while mounted. */
function NeonBackdrop() {
  return (
    <View testID="customisation-backdrop" style={styles.fill}>
      <View style={[styles.glow, styles.top]} />
      <View style={[styles.glow, styles.bottom]} />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  fill: { ...StyleSheet.absoluteFillObject, backgroundColor: theme.colors.bg, overflow: 'hidden' },
  glow: { position: 'absolute', width: 420, height: 420, borderRadius: 210, opacity: 0.22 },
  top: { top: -160, left: -120, backgroundColor: theme.colors.cyan },
  bottom: { bottom: -180, right: -140, backgroundColor: theme.colors.violet },
}));

export default defineFill({ component: NeonBackdrop });
