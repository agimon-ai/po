import type { NativeColorToken } from '@agimon-ai/po-theme';
import { ActivityIndicator, type StyleProp, View, type ViewStyle } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';

import { useSurfaceActivity } from '../exports/surfaceActivity';

export interface SpinnerProps {
  /**
   * What the wait is for. Given one, the spinner is a progress indicator in a
   * live region, so a screen reader says "Loading providers" instead of
   * nothing. Without one it is hidden from screen readers.
   */
  label?: string;
  /** A theme token, never system blue. Defaults to `dim`. */
  color?: NativeColorToken;
  size?: 'small' | 'large';
  style?: StyleProp<ViewStyle>;
}

/** The platform's own activity indicator in a theme colour; decorative unless it is given a label. */
export function Spinner({ label, color = 'dim', size = 'small', style }: SpinnerProps) {
  const { theme } = useUnistyles();
  const active = useSurfaceActivity();
  const indicator = <ActivityIndicator animating={active} color={theme.colors[color]} size={size} />;
  if (label === undefined) {
    return (
      <View
        style={style}
        accessible={false}
        importantForAccessibility="no-hide-descendants"
        accessibilityElementsHidden
      >
        {indicator}
      </View>
    );
  }
  return (
    <View
      style={style}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityLiveRegion="polite"
      accessibilityState={{ busy: true }}
    >
      {indicator}
    </View>
  );
}
