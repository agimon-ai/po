/*
 * Types the Unistyles theme for this package's native routes. The app registers
 * the same `dark` and `light` themes at runtime; this only lets the colocated
 * StyleSheet.create calls typecheck against them.
 */
import type { PoNativeTheme } from '@agimon-ai/po-theme';

declare module 'react-native-unistyles' {
  export interface UnistylesThemes {
    dark: PoNativeTheme;
    light: PoNativeTheme;
  }
}
