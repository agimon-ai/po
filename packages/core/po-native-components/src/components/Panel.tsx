import type { ReactNode } from 'react';
import { type StyleProp, View, type ViewProps, type ViewStyle } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';
import { wrapText } from '../lib/wrapText';

export interface PanelPartProps extends Omit<ViewProps, 'children' | 'style'> {
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

/** The bordered card surface: a tool card, a run card, a device row. */
export function Panel({ style, children, ...props }: PanelPartProps) {
  return (
    <View style={[styles.panel, style]} {...props}>
      {wrapText(children, styles.text)}
    </View>
  );
}

/** A panel's title row; it carries the header role. */
export function PanelHeader({ style, children, ...props }: PanelPartProps) {
  return (
    <View accessibilityRole="header" style={[styles.header, style]} {...props}>
      {wrapText(children, styles.title)}
    </View>
  );
}

/** A panel's recessed body: the deep well the header sits above. */
export function PanelBody({ style, children, ...props }: PanelPartProps) {
  return (
    <View style={[styles.body, style]} {...props}>
      {wrapText(children, styles.text)}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  panel: {
    overflow: 'hidden',
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    minHeight: theme.spacing(8),
    paddingHorizontal: 11,
  },
  body: {
    borderTopWidth: 1,
    borderTopColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.deep,
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(2),
  },
  title: {
    color: theme.colors.hi,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
  },
  text: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
}));
