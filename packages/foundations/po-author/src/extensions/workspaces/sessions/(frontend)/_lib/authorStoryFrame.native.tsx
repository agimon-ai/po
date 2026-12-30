// Story-only support. Runtime routes must not import this file.
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import type { ReactNode } from 'react';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../../../types/unistyles.native';

export function AuthorStoryFrame({ children, scheme = 'dark' }: { children: ReactNode; scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.frame}>{children}</View>
    </PoNativeProvider>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  frame: { width: 402, height: 852, backgroundColor: theme.colors.bg },
}));
