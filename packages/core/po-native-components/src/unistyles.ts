/*
 * Registers Po's native themes for story renders only. style-system imports
 * this file through `unistylesConfig` before any story module. It is never
 * exported: in the app, po-native registers the same themes before it loads
 * this package, and a second configure call would fight it.
 */
import { NATIVE_THEMES } from '@agimon-ai/po-theme';
import { StyleSheet } from 'react-native-unistyles';

StyleSheet.configure({
  themes: NATIVE_THEMES,
  settings: { adaptiveThemes: true },
});
