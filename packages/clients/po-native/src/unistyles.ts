/*
 * Registers Po's native themes with Unistyles. Must be imported before any StyleSheet.create call,
 * so src/index.tsx imports it first.
 */
import { NATIVE_THEMES, type PoNativeTheme } from '@agimon-ai/po-theme';
import { StyleSheet } from 'react-native-unistyles';

declare module 'react-native-unistyles' {
  export interface UnistylesThemes {
    dark: PoNativeTheme;
    light: PoNativeTheme;
  }
}

StyleSheet.configure({
  themes: NATIVE_THEMES,
  settings: { adaptiveThemes: true },
});
