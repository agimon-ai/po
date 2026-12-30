// Story-only support. Runtime routes must not import this file.
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../../../types/unistyles.native';
import { calendarStyles } from './calendarStyles.native';
export function CalendarStoryFrame({ children, scheme = 'dark' }: { children: ReactNode; scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={calendarStyles.frame}>{children}</View>
    </PoNativeProvider>
  );
}

export { calendarStyles as storyStyles } from './calendarStyles.native';
