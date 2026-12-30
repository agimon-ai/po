import type { NativeFontStack } from '@agimon-ai/po-theme';
import { Platform } from 'react-native';

/**
 * The font family a native style names for a stack: the platform font on iOS
 * and Android until the brand families are bundled, and the brand family with
 * a CSS generic fallback on web, where story renders run. On web the variable
 * face comes first, as in theme.css: fontsource registers it as "<family>
 * Variable", so the plain name alone matches nothing and falls back.
 *
 * ponytail: load IBM Plex Sans and JetBrains Mono through expo-font and return
 * `stack.family` everywhere once the native visual review starts.
 */
export function fontOf(stack: NativeFontStack): string {
  return Platform.select({
    ios: stack.ios,
    android: stack.android,
    default: `${stack.family} Variable, ${stack.family}, ${stack.android}`,
  });
}
