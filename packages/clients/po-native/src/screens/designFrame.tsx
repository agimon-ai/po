/*
 * Story-only: an iPhone 17 Pro sized frame for screen mockups. Runtime code never imports this.
 */
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import { NATIVE_THEMES, type PoNativeTheme } from '@agimon-ai/po-theme';
import type { ReactNode } from 'react';
import { View } from 'react-native';
import { ScopedTheme, UnistylesRuntime } from 'react-native-unistyles';

export type DesignScheme = 'light' | 'dark';

/** iPhone 17 Pro in points. The native-app preset pins dark, so a light story pins the theme here. */
export function PhoneFrame({
  scheme,
  width = 402,
  height = 852,
  fontScale,
  children,
}: {
  scheme?: DesignScheme;
  width?: number;
  height?: number;
  /** Deterministic type ramp for preview, not OS Dynamic Type. */
  fontScale?: number;
  children: ReactNode;
}) {
  if (scheme !== undefined) {
    UnistylesRuntime.setAdaptiveThemes(false);
    if (fontScale !== undefined) {
      const base = NATIVE_THEMES[scheme];
      const scale = (ramp: PoNativeTheme['fontSize']) =>
        Object.fromEntries(
          Object.entries(ramp).map(([key, size]) => [key, size * fontScale]),
        ) as PoNativeTheme['fontSize'];
      UnistylesRuntime.updateTheme(scheme, () => ({
        ...base,
        fontSize: scale(base.fontSize),
        lineHeight: scale(base.lineHeight),
        lineHeightRelaxed: scale(base.lineHeightRelaxed),
      }));
      // The web runtime notifies cached styles before it updates the CSS-variable theme snapshot.
      // Notify again with that snapshot current, including when the requested scheme was already active.
      UnistylesRuntime.updateTheme(scheme, (current) => current);
    }
    UnistylesRuntime.setTheme(scheme);
  }
  const frame = (
    <PoNativeProvider>
      <View style={{ width, height, overflow: 'hidden' }}>{children}</View>
    </PoNativeProvider>
  );
  return scheme !== undefined && fontScale !== undefined ? <ScopedTheme name={scheme}>{frame}</ScopedTheme> : frame;
}
