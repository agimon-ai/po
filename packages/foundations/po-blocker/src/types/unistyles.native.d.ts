import type { PoNativeTheme } from '@agimon-ai/po-theme';

declare module 'react-native-unistyles' {
  export interface UnistylesThemes {
    dark: PoNativeTheme;
    light: PoNativeTheme;
  }
}
