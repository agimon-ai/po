import { Switch as RNSwitch, type StyleProp, type ViewStyle } from 'react-native';
import { withUnistyles } from 'react-native-unistyles';

import { selectionTick } from '../lib/haptics';

/**
 * Theme colours reach the platform switch through withUnistyles, so it follows theme changes. The thumb
 * is `on-selected` (near white in both schemes, as the platform thumb is), never a surface colour that
 * would go dark in dark mode. `activeThumbColor` only reaches react-native-web, whose own default is teal.
 */
const ThemedSwitch = withUnistyles(RNSwitch, (theme) => ({
  trackColor: { true: theme.colors.green, false: theme.colors.border },
  ios_backgroundColor: theme.colors.border,
  thumbColor: theme.colors['on-selected'],
  activeThumbColor: theme.colors['on-selected'],
}));

export interface SwitchProps {
  value: boolean;
  onValueChange: (value: boolean) => void;
  disabled?: boolean;
  /** What the switch turns on, such as "Resize large images". */
  accessibilityLabel?: string;
  style?: StyleProp<ViewStyle>;
}

/** The web Switch as the platform's own: jade track when on, a selection tick on each change. */
export function Switch({ value, onValueChange, disabled = false, accessibilityLabel, style }: SwitchProps) {
  return (
    <ThemedSwitch
      value={value}
      disabled={disabled}
      accessibilityLabel={accessibilityLabel}
      onValueChange={(next) => {
        selectionTick();
        onValueChange(next);
      }}
      style={style}
    />
  );
}
