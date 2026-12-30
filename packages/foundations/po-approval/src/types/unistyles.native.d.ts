import type { PoNativeTheme } from '@agimon-ai/po-theme';

declare module 'react-native-unistyles' {
  interface UnistylesThemes {
    light: PoNativeTheme;
    dark: PoNativeTheme;
  }
}
