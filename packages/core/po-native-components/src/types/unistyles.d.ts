/*
 * The theme shape this package's StyleSheet.create callbacks read. Private to
 * the package: the app that registers the themes (po-native, or src/unistyles.ts
 * for stories) declares the same shape, and interface merging accepts the
 * identical declaration twice.
 */
import type { PoNativeTheme } from '@agimon-ai/po-theme';

declare module 'react-native-unistyles' {
  export interface UnistylesThemes {
    dark: PoNativeTheme;
    light: PoNativeTheme;
  }
}
