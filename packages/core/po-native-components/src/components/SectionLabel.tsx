import { Text, type TextProps } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { fontOf } from '../lib/fonts';

function raiseFirst(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * Native Text has no `first-letter`, so the label is raised to sentence case
 * here: a lone string, or the leading string of mixed children such as
 * `size {size}`.
 */
function sentenceCase(children: TextProps['children']): TextProps['children'] {
  if (typeof children === 'string') return raiseFirst(children);
  if (Array.isArray(children) && typeof children[0] === 'string') {
    return [raiseFirst(children[0]), ...children.slice(1)];
  }
  return children;
}

/** The quiet sentence-case heading over a section (Sessions, Activity, Devices). */
export function SectionLabel({ style, children, ...props }: TextProps) {
  return (
    <Text accessibilityRole="header" style={[styles.label, style]} {...props}>
      {sentenceCase(children)}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  label: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.semibold,
  },
}));
