import type { PoNativeTheme } from '@agimon-ai/po-theme';

declare module 'react-native-unistyles' {
  export interface UnistylesThemes {
    light: PoNativeTheme;
    dark: PoNativeTheme;
  }
}
